import { createHash } from "node:crypto";
import { artistAliasIndex, type AliasArtist } from "../catalog/artist-aliases.ts";

export type MigrationJson =
  | null
  | boolean
  | number
  | string
  | readonly MigrationJson[]
  | { readonly [key: string]: MigrationJson };
type Digest = string;

export type MigrationSnapshot = {
  sourceId: string;
  editionId: string;
  editionYear: number;
  /** Digest of a shared, immutable document manifest, including acquisition outcomes. */
  inputDigest: Digest;
  /** Digest of the same frozen catalogue and identity baseline. */
  baselineDigest: Digest;
};

export type MigrationProjection = {
  snapshot: MigrationSnapshot;
  implementation: { adapter: string; revision: string };
  extraction: {
    facts: MigrationJson;
    evidence: MigrationJson;
    assertionScope: MigrationJson;
    completeness: MigrationJson;
    conflicts: MigrationJson;
    omissions: MigrationJson;
  };
  catalogueEffects?: MigrationCatalogueEffects;
  decision: {
    changes: MigrationJson;
    reviewReasons: MigrationJson;
    publicationEligibility: MigrationJson;
    proposedDownstreamWork: MigrationJson;
  };
};

export type MigrationCatalogueEffects = {
  roster: MigrationJson;
  tickets: MigrationJson;
  provenance: MigrationJson;
  publications: MigrationJson;
  notifications: MigrationJson;
  outbox: MigrationJson;
  audits: MigrationJson;
  providerWork: MigrationJson;
};

export type MigrationDisposition = {
  category: "verifiedCorrection" | "approvedBehaviorChange";
  differenceId: Digest;
  evidenceRef: string;
  approvalRef: string;
};

function canonicalJson(value: MigrationJson): string {
  if (typeof value === "number" && !Number.isFinite(value))
    throw new TypeError("Non-finite parity input");
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Readonly<Record<string, MigrationJson>>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Missing parity value");
  return encoded;
}

export function migrationDigest(value: MigrationJson): Digest {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

const sectionKeys = {
  extraction: ["facts", "evidence", "assertionScope", "completeness", "conflicts", "omissions"],
  decision: ["changes", "reviewReasons", "publicationEligibility", "proposedDownstreamWork"],
  catalogueEffects: [
    "roster",
    "tickets",
    "provenance",
    "publications",
    "notifications",
    "outbox",
    "audits",
    "providerWork",
  ],
} as const;
const digestPattern = /^[0-9a-f]{64}$/u;

function validSnapshot(snapshot: MigrationSnapshot) {
  return (
    Boolean(snapshot.sourceId && snapshot.editionId) &&
    Number.isInteger(snapshot.editionYear) &&
    snapshot.editionYear >= 1900 &&
    snapshot.editionYear <= 9999 &&
    digestPattern.test(snapshot.inputDigest) &&
    digestPattern.test(snapshot.baselineDigest)
  );
}

/** Compare projections of a single pinned case. Never authorizes activation or publication. */
export function compareMigrationProjections(
  legacy: MigrationProjection,
  recipe: MigrationProjection,
  dispositions: readonly MigrationDisposition[] = [],
) {
  if (!validSnapshot(legacy.snapshot) || !validSnapshot(recipe.snapshot)) {
    throw new TypeError("Missing or invalid pinned parity context");
  }

  const context = {
    legacy: legacy.snapshot,
    recipe: recipe.snapshot,
  };
  const sameContext = canonicalJson(context.legacy) === canonicalJson(context.recipe);
  const implementation = { legacy: legacy.implementation, recipe: recipe.implementation };
  const implementationChanged =
    canonicalJson(implementation.legacy) !== canonicalJson(implementation.recipe);

  const differences = (Object.keys(sectionKeys) as (keyof typeof sectionKeys)[]).flatMap(
    (section) => {
      const left = legacy[section] as Readonly<Record<string, MigrationJson>> | undefined;
      const right = recipe[section] as Readonly<Record<string, MigrationJson>> | undefined;
      if (!left && !right) return [];
      return sectionKeys[section].flatMap((key) => {
        const before = left ? left[key] : "notEvaluated";
        const after = right ? right[key] : "notEvaluated";
        const beforeDigest = migrationDigest(before);
        const afterDigest = migrationDigest(after);
        if (beforeDigest === afterDigest) return [];
        const differenceId = migrationDigest({
          context,
          implementation,
          section,
          key,
          beforeDigest,
          afterDigest,
        });
        const matches = dispositions.filter((entry) => entry.differenceId === differenceId);
        const entry = matches[0];
        const accepted =
          sameContext &&
          matches.length === 1 &&
          (entry.category === "verifiedCorrection" ||
            entry.category === "approvedBehaviorChange") &&
          Boolean(entry.evidenceRef.trim() && entry.approvalRef.trim());
        return [
          {
            section,
            key,
            differenceId,
            beforeDigest,
            afterDigest,
            disposition: accepted ? entry : null,
          },
        ];
      });
    },
  );
  const status = !sameContext
    ? "contextMismatch"
    : differences.some((difference) => difference.disposition === null)
      ? "unresolvedDifference"
      : differences.length
        ? "approvedDifferences"
        : "equivalent";
  return {
    version: 1 as const,
    status,
    context,
    implementation,
    implementationChanged,
    differences,
  };
}

/** Diagnostic only: a unique label owner is not a reviewed billing or an approval. */
export function resolveMigrationLineupLabels(labels: readonly string[], artists: AliasArtist[]) {
  const lookup = artistAliasIndex(artists);
  return labels.map((label) => {
    const ownerIds = lookup(label)
      .map(({ id }) => id)
      .sort();
    return { label, ownerIds, artistId: ownerIds.length === 1 ? ownerIds[0] : null };
  });
}
