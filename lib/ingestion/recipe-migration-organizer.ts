import { parseEditionOrganizer } from "./adapters/edition-organizer.ts";
import { registeredEditionOrganizerSource } from "./edition-organizer-collector.ts";
import {
  compareMigrationProjections,
  migrationDigest,
  type MigrationDisposition,
} from "./recipe-migration-parity.ts";
import type { Capture } from "./recipes/capture.ts";
import { reconcileSealedRecipeReview } from "./recipes/review-observations.ts";
import { organizerIntervalBlocker, planOrganizerReview } from "./recipes/review-organizer-plan.ts";
import { recipeBinding } from "./recipes/schema.ts";
import { prepareRecipeCaptureSet, replaySealedRecipe } from "./recipes/sealed-replay.ts";

type OrganizerBinding = Parameters<typeof registeredEditionOrganizerSource>[0] & {
  id: string;
  editionId: string;
  editionYear: number;
};

/** Compare the registered terms reader with sealed recipe observations on the same captured bytes. */
export function reportOrganizerMigrationCase(
  input: {
    source: OrganizerBinding;
    baseline: { startDate: string | null; endDate: string | null; organizerName: string | null };
    binding: unknown;
    recipe: unknown;
    captures: readonly Capture[];
    expiresAt: string;
    replayAt: string;
    reviewedName?: string;
  },
  revisions: { legacy: string; recipe: string },
  dispositions: readonly MigrationDisposition[] = [],
) {
  const { source, baseline, binding, recipe, captures, expiresAt, replayAt } = input;
  if (!registeredEditionOrganizerSource(source) || !source.id)
    throw new Error("Unbound organizer evidence source");
  if (![revisions.legacy, revisions.recipe].every((rev) => /^[0-9a-f]{40}$/u.test(rev)))
    throw new Error("Migration report requires exact implementation commits");
  const parsedBinding = recipeBinding.parse(binding);
  const recipeEntryUrl = parsedBinding.origin + parsedBinding.entryPath;
  const sealed = prepareRecipeCaptureSet(parsedBinding, recipe, captures, expiresAt);
  const replay = replaySealedRecipe(
    parsedBinding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    sealed.captures,
    replayAt,
  );
  if (replay.status !== "replayed" || replay.preview.editionYear !== source.editionYear)
    throw new Error("Organizer recipe fixture cannot be replayed for the pinned edition");
  const terms = sealed.captures.find(({ url, format }) => url === source.url && format === "html");
  const descriptor = sealed.manifest.documents.find(({ url }) => url === source.url);
  const proof = terms
    ? parseEditionOrganizer(terms.body, source.festivalSlug, source.editionYear, terms.url)
    : null;
  const legacyFacts = {
    organizerName: proof?.name ?? null,
    interval: proof ? { startDate: proof.startDate, endDate: proof.endDate } : null,
  };
  const legacyDatesMatch =
    !!proof && proof.startDate === baseline.startDate && proof.endDate === baseline.endDate;
  const { organizerName, lineup } = replay.preview.observations;
  const reconciliation = reconcileSealedRecipeReview({
    captureId: sealed.sha256,
    attempt: { sourceId: source.id, editionId: source.editionId },
    preview: replay.preview,
  });
  const provenanceBlocker =
    organizerName && organizerName.evidence.url !== source.url
      ? "organizerPageMismatch"
      : recipeEntryUrl !== source.url
        ? "recipeEntryDoesNotMatchRegisteredSource"
        : null;
  const interval = organizerName?.interval;
  const recipeFacts = {
    organizerName: organizerName?.value ?? null,
    interval: interval ? { startDate: interval.startDate, endDate: interval.endDate } : null,
  };
  const snapshot = {
    sourceId: source.id,
    editionId: source.editionId,
    editionYear: source.editionYear,
    inputDigest: migrationDigest({
      documents: sealed.manifest.documents,
      expiresAt,
      replayAt,
      runtime: process.version,
    }),
    baselineDigest: migrationDigest({
      source: {
        id: source.id,
        slug: source.festivalSlug,
        url: source.url,
        parserKey: source.parserKey,
      },
      baseline,
      reviewedName: input.reviewedName ?? null,
    }),
  };
  const intervalBlocker = organizerName
    ? organizerIntervalBlocker(organizerName, source.url, baseline.startDate, baseline.endDate)
    : null;
  const plan =
    input.reviewedName === undefined
      ? null
      : organizerName && provenanceBlocker
        ? { status: "blocked" as const, reason: provenanceBlocker }
        : planOrganizerReview({
            preview: replay.preview,
            observationPreview: reconciliation,
            sourceId: source.id,
            editionId: source.editionId,
            festivalSlug: source.festivalSlug,
            editionYear: source.editionYear,
            sourceUrl: source.url,
            startDate: baseline.startDate,
            endDate: baseline.endDate,
            name: input.reviewedName,
            requireObservedInterval: true,
          });
  const comparableDecision = {
    changes: "applicationNotEvaluated",
    proposedDownstreamWork: "notEvaluated",
  } as const;
  const comparison = compareMigrationProjections(
    {
      snapshot,
      implementation: { adapter: "legacyOrganizerTerms", revision: revisions.legacy },
      extraction: {
        facts: legacyFacts,
        evidence: { descriptor: descriptor ?? null, proof: proof ?? null },
        assertionScope: "organizer",
        completeness: terms ? "termsCaptured" : "missingTerms",
        conflicts: proof && !legacyDatesMatch ? ["editionDatesMismatch"] : [],
        omissions: proof ? [] : ["organizerName"],
      },
      decision: {
        ...comparableDecision,
        reviewReasons: legacyDatesMatch
          ? ["organizerRequiresProtectedReview"]
          : ["unprovenEditionDates"],
        publicationEligibility: legacyDatesMatch ? "reviewOnly" : "blocked",
      },
    },
    {
      snapshot,
      implementation: {
        adapter: "sealedRecipeReplay",
        revision: revisions.recipe + ":" + sealed.manifest.pairSha256,
      },
      extraction: {
        facts: recipeFacts,
        evidence: { organizerName: organizerName ?? null, steps: replay.preview.steps },
        assertionScope: lineup ? "mixedClaims" : "organizer",
        completeness: reconciliation.requiredCollectionComplete,
        conflicts: [
          ...reconciliation.review.map(({ reason }) => reason),
          ...(provenanceBlocker ? [provenanceBlocker] : []),
          ...(intervalBlocker && intervalBlocker !== provenanceBlocker ? [intervalBlocker] : []),
        ],
        omissions: organizerName ? [] : ["organizerName"],
      },
      decision: {
        ...comparableDecision,
        reviewReasons:
          plan?.status === "planned"
            ? ["organizerRequiresProtectedReview"]
            : plan
              ? [plan.reason]
              : [],
        publicationEligibility:
          plan?.status === "planned" ? "reviewOnly" : (plan?.status ?? "notEvaluated"),
      },
    },
    dispositions,
  );
  return {
    comparison,
    migrationStatus: "blocked" as const,
    inventoryFamily: "organizerDiscovery",
    evidenceGaps: [
      "sourceWideCoverageNotEstablished",
      plan?.status === "planned"
        ? "protectedApplicationNotEvaluated"
        : "protectedDecisionNotEvaluated",
      "downstreamProposalNotEvaluated",
    ],
    observed: { legacy: proof?.name ?? null, recipe: organizerName?.value ?? null },
    recipeEntryUrl,
    recipeOrganizerEvidence: organizerName?.evidence ?? null,
    recipeOrganizerInterval: interval ?? null,
    recipeOrganizerDecision: plan?.status ?? "notEvaluated",
    recipeOrganizerBlocker: plan?.status === "blocked" ? plan.reason : null,
    recipeDiscoveryComplete: reconciliation.requiredCollectionComplete,
  };
}
