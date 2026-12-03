import { novarockTicketsUrl } from "./adapters/novarock.ts";
import { replayNovarockMigrationCase } from "./recipe-migration-novarock.ts";
import {
  compareMigrationProjections,
  migrationDigest,
  type MigrationCatalogueEffects,
  type MigrationDisposition,
  type MigrationSnapshot,
} from "./recipe-migration-parity.ts";

export type NovarockMigrationRevisions = { legacy: string; recipe: string };
export type NovarockEffectsReceipt = {
  /** Produced from the exact observation and comparison scope in a disposable DB, not an approval. */
  scopeSha256: string;
  legacy: MigrationCatalogueEffects;
  recipe: MigrationCatalogueEffects;
};

function definedChanges<T extends object>(changes: T[] | null) {
  return (
    changes?.map(
      (change) =>
        Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)) as T,
    ) ?? null
  );
}

/** Fixture-only comparison; even approved difference records cannot turn it into cutover evidence. */
export async function reportNovarockMigrationCase(
  input: Parameters<typeof replayNovarockMigrationCase>[0],
  revisions: NovarockMigrationRevisions,
  options: {
    effects?: NovarockEffectsReceipt;
    dispositions?: readonly MigrationDisposition[];
  } = {},
) {
  if (![revisions.legacy, revisions.recipe].every((rev) => /^[0-9a-f]{40}$/u.test(rev)))
    throw new Error("Offline ledger requires exact implementation commits");
  const report = await replayNovarockMigrationCase(input);
  const { legacy, recipe, billingComparison, ticketComparison } = report;
  const snapshot: MigrationSnapshot = {
    sourceId: report.sourceId,
    editionId: report.editionId,
    editionYear: recipe.preview.editionYear,
    inputDigest: report.inputDigest,
    baselineDigest: report.baselineDigest,
  };
  const pairSha256 = recipe.manifest.pairSha256;
  const scopeSha256 = migrationDigest({ snapshot, revisions, pairSha256 });
  const effects = options.effects?.scopeSha256 === scopeSha256 ? options.effects : undefined;
  const plan = billingComparison.lineupPlan;
  const comparison = compareMigrationProjections(
    {
      snapshot,
      implementation: { adapter: "legacyDispatcher", revision: revisions.legacy },
      extraction: {
        facts: {
          billing: billingComparison.legacy,
          ticketStatus: ticketComparison.legacyStock,
          ticketsUrl: legacy.extraction?.ticketsUrl ?? null,
        },
        evidence: {
          fields: legacy.extraction?.evidence ?? [],
          requests: legacy.requests,
          status: legacy.status,
        },
        assertionScope: legacy.extraction?.lineupScope ?? null,
        completeness: { roster: "notEstablished" },
        conflicts: legacy.extraction?.warnings ?? [],
        omissions: legacy.extraction ? [] : ["extraction"],
      },
      decision: {
        changes: legacy.decision?.changes ?? null,
        reviewReasons: legacy.decision?.reviewReasons ?? [],
        publicationEligibility: legacy.decision?.publishable ?? false,
        proposedDownstreamWork: "notEvaluated",
      },
      ...(effects && { catalogueEffects: effects.legacy }),
    },
    {
      snapshot,
      implementation: {
        adapter: "sealedRecipeReplay",
        revision: revisions.recipe + ":" + pairSha256,
      },
      extraction: {
        facts: {
          billing: billingComparison.recipe,
          ticketStatus: recipe.stock?.status === "unproven" ? null : (recipe.stock?.status ?? null),
          ticketsUrl:
            recipe.stock && recipe.stock.status !== "unproven" ? novarockTicketsUrl : null,
        },
        evidence: {
          stock: recipe.stock,
          ticketClaims: recipe.ticketReview.batch.observations,
          lineup: recipe.preview.observations.lineup ?? null,
          steps: recipe.preview.steps,
          failures: recipe.acquisitionFailures ?? [],
        },
        assertionScope: billingComparison.recipe ? "announcement" : null,
        completeness: {
          roster: "notEstablished",
          requiredCollection: recipe.preview.requiredCollectionComplete,
        },
        conflicts: recipe.review.review,
        omissions: [
          ...(!billingComparison.recipe ? ["billing"] : []),
          ...(!recipe.stock || recipe.stock.status === "unproven" ? ["stock"] : []),
        ],
      },
      decision: {
        changes: {
          lineup: plan && plan.status !== "blocked" ? plan.additions : null,
          tickets: ticketComparison.recipeChanges,
        },
        reviewReasons: plan?.status === "blocked" ? [plan.reason] : [],
        publicationEligibility: "offlineOnly",
        proposedDownstreamWork: "notEvaluated",
      },
      ...(effects && { catalogueEffects: effects.recipe }),
    },
    options.dispositions,
  );
  return {
    comparison,
    scopeSha256,
    pairSha256,
    runtime: report.runtime,
    evidenceKind: "fixtureOnly" as const,
    migrationStatus: "blocked" as const,
    responseReceipts: input.responses
      .map(({ body: _body, ...receipt }) => receipt)
      .sort((a, b) => a.url.localeCompare(b.url)),
    decisions: {
      ticket: {
        ...ticketComparison,
        legacyChanges: definedChanges(ticketComparison.legacyChanges),
        recipeChanges: definedChanges(ticketComparison.recipeChanges),
      },
      billing: {
        ...billingComparison,
        legacyLineupChanges: definedChanges(billingComparison.legacyLineupChanges),
      },
    },
    effects: effects
      ? {
          boundary: "innerCatalogueWriters" as const,
          legacy: effects.legacy,
          recipe: effects.recipe,
        }
      : null,
    evidenceGaps: [
      ...report.evidenceGaps.filter((gap) => gap !== "publicationAndDownstreamEffectsNotEvaluated"),
      effects
        ? "protectedDecisionAndAuditNotEvaluated"
        : "publicationAndDownstreamEffectsNotEvaluated",
      ...(options.effects && !effects ? ["effectReceiptScopeMismatch"] : []),
    ],
  };
}
