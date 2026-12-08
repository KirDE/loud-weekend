import { parseEditionOrganizer } from "./adapters/edition-organizer.ts";
import { registeredEditionOrganizerSource } from "./edition-organizer-collector.ts";
import {
  compareMigrationProjections,
  migrationDigest,
  type MigrationDisposition,
} from "./recipe-migration-parity.ts";
import type { Capture } from "./recipes/capture.ts";
import { reconcileSealedRecipeReview } from "./recipes/review-observations.ts";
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
  const legacyFacts = { organizerName: proof?.name ?? null };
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
  const recipeFacts = { organizerName: organizerName?.value ?? null };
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
  // Sealed organizer observations prove a year only. The catalogue interval
  // is a comparison baseline and cannot stand in for observed dates.
  const supportedOrganizer =
    organizerName &&
    !lineup &&
    !reconciliation.review.length &&
    reconciliation.requiredCollectionComplete;
  const recipeOrganizerBlocker =
    input.reviewedName === undefined
      ? null
      : !supportedOrganizer
        ? "unsupportedClaims"
        : (provenanceBlocker ??
          (organizerName.value === input.reviewedName
            ? "recipeEditionDatesUnproven"
            : "intentMismatch"));
  const recipeOrganizerDecision = recipeOrganizerBlocker ? "blocked" : "notEvaluated";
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
          ...(organizerName ? ["recipeEditionDatesUnproven"] : []),
        ],
        omissions: organizerName ? [] : ["organizerName"],
      },
      decision: {
        ...comparableDecision,
        reviewReasons: recipeOrganizerBlocker ? [recipeOrganizerBlocker] : [],
        publicationEligibility: recipeOrganizerDecision,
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
      "protectedDecisionNotEvaluated",
      "downstreamProposalNotEvaluated",
    ],
    observed: { legacy: proof?.name ?? null, recipe: organizerName?.value ?? null },
    recipeEntryUrl,
    recipeOrganizerEvidence: organizerName?.evidence ?? null,
    recipeOrganizerDecision,
    recipeOrganizerBlocker,
    recipeDiscoveryComplete: reconciliation.requiredCollectionComplete,
  };
}
