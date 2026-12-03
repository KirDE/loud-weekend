import { createHash } from "node:crypto";

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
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
    facts: Json;
    evidence: Json;
    assertionScope: Json;
    completeness: Json;
    conflicts: Json;
    omissions: Json;
  };
  decision: {
    changes: Json;
    reviewReasons: Json;
    publicationEligibility: Json;
    proposedDownstreamWork: Json;
  };
};

export type MigrationDisposition = {
  category: "verifiedCorrection" | "approvedBehaviorChange";
  differenceId: Digest;
  evidenceRef: string;
  approvalRef: string;
};

function canonicalJson(value: Json): string {
  if (typeof value === "number" && !Number.isFinite(value))
    throw new TypeError("Non-finite parity input");
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Readonly<Record<string, Json>>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Missing parity value");
  return encoded;
}

function digest(value: Json): Digest {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

const sections = ["extraction", "decision"] as const;
const extractionKeys = [
  "facts",
  "evidence",
  "assertionScope",
  "completeness",
  "conflicts",
  "omissions",
];
const decisionKeys = [
  "changes",
  "reviewReasons",
  "publicationEligibility",
  "proposedDownstreamWork",
];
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

  const differences = sections.flatMap((section) => {
    const keys = section === "extraction" ? extractionKeys : decisionKeys;
    return keys.flatMap((key) => {
      const before = (legacy[section] as Readonly<Record<string, Json>>)[key];
      const after = (recipe[section] as Readonly<Record<string, Json>>)[key];
      const beforeDigest = digest(before);
      const afterDigest = digest(after);
      if (beforeDigest === afterDigest) return [];
      const differenceId = digest({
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
        (entry.category === "verifiedCorrection" || entry.category === "approvedBehaviorChange") &&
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
  });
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
