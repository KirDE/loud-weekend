import { artistAliasIndex, type AliasArtist } from "../catalog/artist-aliases.ts";
import { editionDateProblem, isCalendarDate } from "../domain/edition-dates.ts";
import type { Festival } from "../domain/festival.ts";
import { hasOfficialMarkupAdapter } from "./adapters/official-markup.ts";
import { extractFestivalCandidate } from "./extract.ts";
import { evaluateCandidate } from "./policy.ts";
import {
  finalLineupBlocksAdditions,
  hasRosterOnlyIdentityProof,
  planLineupReview,
  proposePartialLineupArtists,
  prepareLineupReview,
  type LineupPlanningBaseline,
  type LineupPlanningIdentity,
  type RosterProofArtist,
} from "./recipes/review-lineup-plan.ts";
import { planHeadlinerAdditions } from "./recipes/review-headliner-additions.ts";
import { compareGroupedLineup } from "./recipes/grouped-lineup-comparison.ts";
import { lineupDecisionIntent } from "./recipes/review-receipt.ts";
import { reconcileSealedRecipeReview } from "./recipes/review-observations.ts";
import { prepareRecipeCaptureSet, replaySealedRecipe } from "./recipes/sealed-replay.ts";
import { scopedLineupProfile, validateRecipePair } from "./recipes/schema.ts";
import type { Capture } from "./recipes/capture.ts";
import {
  compareMigrationProjections,
  migrationDigest,
  type MigrationDisposition,
  type MigrationJson,
  type MigrationSnapshot,
} from "./recipe-migration-parity.ts";
import type { FestivalSource } from "./types.ts";

type ReplayObservations = Extract<
  ReturnType<typeof replaySealedRecipe>,
  { status: "replayed" }
>["preview"]["observations"];

type Case = {
  sourceId: string;
  editionId: string;
  source: FestivalSource;
  baseline: Festival;
  artists: RosterProofArtist[];
  binding: unknown;
  recipe: unknown;
  captures: readonly Capture[];
  expiresAt: string;
  replayAt: string;
  reviewedLineup?: LineupPlanningBaseline & {
    identities: LineupPlanningIdentity[];
    selection: Parameters<typeof prepareLineupReview>[1];
    priorOrder?: MigrationJson;
  };
};

export class LegacyMigrationParserUnavailableError extends Error {}

function compareLineupInterval(
  expected: { startDate: string | null; endDate: string | null },
  interval: { startDate?: string; endDate?: string } | undefined,
  editionYear: number,
  editionUnproven: boolean,
) {
  const { startDate, endDate } = interval ?? {};
  const observed =
    isCalendarDate(startDate) && isCalendarDate(endDate) && startDate <= endDate
      ? { startDate, endDate }
      : null;
  const blocker =
    !expected.startDate ||
    !expected.endDate ||
    editionDateProblem(editionYear, expected.startDate, expected.endDate)
      ? ("frozenLineupEditionDatesUnavailable" as const)
      : editionUnproven || (observed && editionDateProblem(editionYear, startDate, endDate))
        ? ("lineupEditionEvidenceUnproven" as const)
        : !observed
          ? ("lineupEditionDatesUnproven" as const)
          : startDate !== expected.startDate || endDate !== expected.endDate
            ? ("lineupEditionDatesMismatch" as const)
            : null;
  return { observed, blocker };
}

function validateLineupIdentities(
  pilot: NonNullable<Case["reviewedLineup"]>,
  artists: RosterProofArtist[],
) {
  const global = new Map(artists.map((artist) => [artist.id, artist]));
  if (
    global.size !== artists.length ||
    new Set(pilot.identities.map(({ id }) => id)).size !== pilot.identities.length
  )
    throw new Error("Offline lineup pilot requires unique frozen artist IDs");
  for (const { identitySha256: _digest, ...artist } of pilot.identities) {
    const pinned = global.get(artist.id);
    if (!pinned)
      throw new Error("Offline lineup pilot must share the same frozen artist identities");
    const { identityState, ...pinnedArtist } = pinned;
    if (migrationDigest(artist) !== migrationDigest(pinnedArtist))
      throw new Error("Offline lineup pilot must share the same frozen artist identities");
    if (identityState !== undefined && identityState !== "LINKED")
      throw new Error("Offline lineup pilot linked proof disagrees with the frozen artist state");
  }
  for (const { artistId, artist } of pilot.lineup) {
    const pinned = global.get(artistId);
    if (
      !pinned ||
      pinned.name !== artist.name ||
      migrationDigest(pinned.aliases) !== migrationDigest(artist.aliases)
    )
      throw new Error("Offline lineup pilot roster identities must match the frozen artist index");
  }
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

function projectReviewedLineup(
  input: Case,
  batch: Parameters<typeof prepareLineupReview>[0],
  sha256: string,
  observation: ReplayObservations["lineup"],
  reviewScope?: "scopedLineupNoChange" | "scopedLineupAdditions",
  coverage?: "partial",
) {
  const pilot = input.reviewedLineup;
  if (!pilot) return null;
  validateLineupIdentities(pilot, input.artists);
  const roster = pilot.lineup.filter(({ status }) => status === "ANNOUNCED");
  for (const [billing, expected] of [
    ["HEADLINER", input.baseline.headliners],
    ["LINEUP", input.baseline.lineup],
  ] as const) {
    const names = roster
      .filter((entry) => entry.billing === billing)
      .map(({ artist }) => artist.name);
    if (migrationDigest(names) !== migrationDigest(expected))
      throw new Error("Offline lineup pilot must share the same frozen roster");
  }
  if (
    input.baseline.completeness !== pilot.completeness.toLowerCase() ||
    Boolean(input.baseline.finalLineup) !== Boolean(pilot.finalLineupFingerprint)
  ) {
    throw new Error("Offline lineup pilot must share the same completeness and finality");
  }
  const lookup = artistAliasIndex(input.artists);
  const pendingNames = coverage
    ? (observation?.value ?? []).filter((name) => lookup(name).length === 0)
    : [];
  const newArtists = proposePartialLineupArtists(observation, pendingNames, input.artists);
  if (!newArtists) return { status: "blocked" as const, reason: "rosterIdentityNotEstablished" };
  const artists =
    coverage && !pilot.selection.length
      ? []
      : lineupDecisionIntent.parse({
          captureId: sha256,
          manifestSha256: sha256,
          artists: pilot.selection,
        }).artists;
  const prepared = prepareLineupReview(batch, artists, pendingNames);
  if (prepared.status === "blocked") return prepared;
  // Match the protected reader: only selected linked identities, not the global search index.
  const selectedIds = new Set(prepared.ids);
  const plan = planLineupReview(
    prepared,
    pilot.lineup,
    pilot.identities.filter(({ id }) => selectedIds.has(id)),
    observation,
    reviewScope === "scopedLineupAdditions"
      ? {
          scope: reviewScope,
          globalArtists: input.artists,
          finality: pilot,
          editionStatus: input.baseline.status.toUpperCase() as Uppercase<Festival["status"]>,
          priorOrder: pilot.priorOrder,
          coverage,
        }
      : reviewScope
        ? { scope: reviewScope, globalArtists: input.artists }
        : undefined,
  );
  if (plan.status === "blocked") return plan;
  const rosterOnly = artists.filter(({ identitySha256 }) => identitySha256 === null);
  if (!reviewScope && rosterOnly.length && !hasRosterOnlyIdentityProof(rosterOnly, input.artists))
    return { status: "blocked" as const, reason: "rosterIdentityNotEstablished" };
  if ((plan.additions.length || newArtists.length) && finalLineupBlocksAdditions(pilot))
    return { status: "blocked" as const, reason: "finalLineupRequiresReview" };
  return {
    status:
      plan.additions.length || newArtists.length ? ("additions" as const) : ("noChanges" as const),
    additions: plan.additions,
    artistClaims: plan.resolved.batch.observations,
    ...(plan.scopedLineupOrder &&
      !newArtists.length && { scopedLineupOrder: plan.scopedLineupOrder }),
    ...(newArtists.length && { proposedArtistCreations: newArtists }),
  };
}

/** Proposed additions only. The existing operational review never consumes this result. */
function projectHeadliners(input: Case, { headliners, lineup }: ReplayObservations) {
  const blocked = <T extends string>(reason: T) => ({ status: "blocked" as const, reason });
  if (!headliners) return blocked("headlinerEvidenceUnavailable");
  const pilot = input.reviewedLineup;
  if (!pilot) return blocked("frozenRosterUnavailable");
  // The caller has evaluated projectReviewedLineup, including the shared frozen baseline checks.
  return planHeadlinerAdditions(
    headliners.items,
    lineup?.value ?? [],
    pilot,
    artistAliasIndex(input.artists),
  );
}

/** Read-only fixture entry point for the legacy single-document catalogue lane. */
export function replaySingleDocumentMigrationCase(input: Case) {
  const { sourceId, editionId, source, baseline, binding, recipe, replayAt } = input;
  if (
    !sourceId ||
    !editionId ||
    baseline.slug !== source.festivalSlug ||
    baseline.editionYear !== source.editionYear
  ) {
    throw new Error("Migration fixture must pin one source and edition");
  }
  if (
    source.strategies.includes("official_markup") &&
    !hasOfficialMarkupAdapter(source.festivalSlug)
  )
    throw new LegacyMigrationParserUnavailableError(
      "Historical official markup adapter is unavailable for " + source.festivalSlug,
    );

  const pair = validateRecipePair(binding, recipe);
  const primaryUrl = pair.binding.origin + pair.binding.entryPath;
  const linkedLineup = pair.recipe.steps[0].linkedLineup;
  const groupedLineup = pair.recipe.steps[0].groupedLineup;
  if (
    (linkedLineup || groupedLineup) &&
    (primaryUrl !== source.url ||
      source.fetchUrl != null ||
      source.followLinkPattern != null ||
      source.headers != null)
  ) {
    const profile = groupedLineup ? "Grouped" : "Linked";
    throw new Error(profile + " lineup comparison requires the exact direct registered source");
  }
  if (primaryUrl !== (source.fetchUrl ?? source.url)) {
    throw new Error("Recipe and legacy entry URLs differ");
  }
  const scopedStep = pair.recipe.steps.find(scopedLineupProfile);
  const scopedProfile = scopedStep && scopedLineupProfile(scopedStep);
  const coverage =
    scopedProfile && "coverage" in scopedProfile ? scopedProfile.coverage : undefined;
  const reviewScope =
    scopedProfile?.reviewPolicy === "additive"
      ? ("scopedLineupAdditions" as const)
      : scopedStep
        ? ("scopedLineupNoChange" as const)
        : undefined;
  if (
    scopedStep &&
    (primaryUrl !== source.url ||
      (coverage &&
        (source.fetchUrl != null || source.followLinkPattern != null || source.headers != null)))
  ) {
    throw new Error("Scoped lineup comparison requires the registered source URL");
  }
  const prepared = prepareRecipeCaptureSet(
    pair.binding,
    pair.recipe,
    input.captures,
    input.expiresAt,
  );
  const documents = prepared.captures;
  const entry = documents.find(({ url }) => url === (source.fetchUrl ?? source.url));
  if (!entry || entry.format !== "html" || documents.length !== 1 || source.followLinkPattern) {
    throw new Error("Legacy fixture requires a single captured HTML entry without discovery");
  }
  const replay = replaySealedRecipe(
    binding,
    recipe,
    prepared.sha256,
    prepared.manifest,
    documents,
    replayAt,
  );
  if (replay.status !== "replayed")
    throw new Error("Migration recipe fixture could not be replayed");
  if (replay.preview.editionYear !== source.editionYear)
    throw new Error("Mismatched recipe fixture edition");

  const extraction = extractFestivalCandidate(entry.body, source, entry.observedAt);
  const decision = evaluateCandidate(
    structuredClone(baseline),
    extraction,
    structuredClone(input.artists),
  );
  const preview = reconcileSealedRecipeReview({
    captureId: prepared.sha256,
    attempt: { sourceId, editionId },
    preview: replay.preview,
  });
  const lineup = replay.preview.observations.lineup;
  const editionStep = groupedLineup ? pair.recipe.steps[0] : scopedStep;
  const lineupEdition = editionStep
    ? projectScopedLineupEdition(input, extraction, replay.preview, editionStep.id)
    : null;
  const groupedLineupPlan = groupedLineup
    ? input.reviewedLineup
      ? compareGroupedLineup(replay.preview, baseline, input.reviewedLineup.lineup, input.artists)
      : { status: "blocked" as const, reason: "groupedLineupBaselineUnavailable" }
    : null;
  const lineupPlan =
    linkedLineup || groupedLineup
      ? null
      : lineupEdition?.recipe.blocker
        ? { status: "blocked" as const, reason: lineupEdition.recipe.blocker }
        : projectReviewedLineup(
            input,
            preview.batch,
            prepared.sha256,
            lineup,
            reviewScope,
            coverage,
          );
  const headlinerPlan = pair.recipe.steps.some(({ fields }) => fields.headliners)
    ? projectHeadliners(input, replay.preview.observations)
    : null;
  return {
    sourceId,
    editionId,
    snapshot: {
      sourceId,
      editionId,
      editionYear: source.editionYear,
      inputDigest: migrationDigest({
        documents: prepared.manifest.documents,
        expiresAt: prepared.manifest.expiresAt,
        replayAt,
        runtime: process.version,
      }),
      baselineDigest: migrationDigest({
        baseline,
        artists: input.artists,
        source,
        reviewedLineup: input.reviewedLineup ?? null,
      }),
    } satisfies MigrationSnapshot,
    pairSha256: prepared.manifest.pairSha256,
    entry: {
      url: entry.url,
      observedAt: entry.observedAt,
      sha256: prepared.manifest.documents[0].sha256,
    },
    ...(lineupEdition && { lineupEdition }),
    ...(reviewScope === "scopedLineupAdditions" && { additiveReview: true as const }),
    legacy: { extraction, decision },
    recipe: {
      replay: replay.preview,
      preview,
      lineupPlan,
      headlinerPlan,
      ...(groupedLineupPlan && { groupedLineupPlan }),
    },
  };
}

function projectScopedLineupEdition(
  { baseline, source }: Case,
  legacy: ReturnType<typeof extractFestivalCandidate>,
  recipe: Extract<ReturnType<typeof replaySealedRecipe>, { status: "replayed" }>["preview"],
  stepId: string,
) {
  const expected = { startDate: baseline.startDate ?? null, endDate: baseline.endDate ?? null };
  const step = recipe.steps.find((step) => step.stepId === stepId);
  const recipeEditionUnproven = step?.outcome === "failed" && step.reason === "editionEvidence";
  return {
    expected,
    legacy: compareLineupInterval(
      expected,
      legacy,
      source.editionYear,
      legacy.observedEditionYears.some((year) => year !== source.editionYear) ||
        (Boolean(legacy.startDate || legacy.endDate) && legacy.observedEditionYears.length !== 1),
    ),
    recipe: compareLineupInterval(
      expected,
      recipe.observations.lineup?.interval,
      source.editionYear,
      recipeEditionUnproven,
    ),
  };
}

/**
 * Compare what the two real paths can currently prove, not a synthetic
 * application of legacy publication policy to a recipe preview.
 */
export function reportSingleDocumentMigrationCase(
  input: Case,
  revisions: { legacy: string; recipe: string },
  dispositions: readonly MigrationDisposition[] = [],
) {
  if (![revisions.legacy, revisions.recipe].every((rev) => /^[0-9a-f]{40}$/u.test(rev))) {
    throw new Error("Migration report requires exact implementation commits");
  }
  const { snapshot, pairSha256, legacy, recipe, lineupEdition, additiveReview } =
    replaySingleDocumentMigrationCase(input);
  const { warnings, evidence, observedEditionYears, fieldEditionYears, ...candidate } =
    legacy.extraction;
  const {
    schemaVersion: _schemaVersion,
    festivalSlug: _festivalSlug,
    sourceUrl: _sourceUrl,
    fetchedAt: _fetchedAt,
    lineupScope,
    artistListMode,
    ...legacyFacts
  } = candidate;
  const { lineup, headliners, organizerName } = recipe.replay.observations;
  const plan = recipe.lineupPlan;
  const groupedPlan = "groupedLineupPlan" in recipe ? recipe.groupedLineupPlan : undefined;
  const legacyEditionBlocker = lineupEdition?.legacy.blocker;
  const legacyPublicationEligible = legacy.decision.publishable && !legacyEditionBlocker;
  const legacyDownstreamWork =
    lineupEdition && !legacy.decision.publishable ? "noEligiblePublication" : "notEvaluated";
  const recipeDownstreamWork = groupedPlan
    ? "noEligiblePublication"
    : additiveReview && plan?.status === "additions"
      ? "scopedLineupAdditionPolicy"
      : lineupEdition && plan
        ? "noEligiblePublication"
        : "notEvaluated";
  const recipeChanges = !plan ? "notEvaluated" : plan.status === "blocked" ? [] : plan.additions;
  const comparedRecipeChanges =
    additiveReview && plan?.status === "additions"
      ? projectScopedLineupChanges(plan, lineup?.value ?? [], input.artists)
      : recipeChanges;
  const identities = input.reviewedLineup
    ? {
        legacy: resolveMigrationLineupLabels(
          [...(legacyFacts.headliners ?? []), ...(legacyFacts.lineup ?? [])],
          input.artists,
        ),
        recipe: resolveMigrationLineupLabels(
          [...(groupedPlan ? (headliners?.value ?? []) : []), ...(lineup?.value ?? [])],
          input.artists,
        ),
      }
    : null;
  const missingIdentity =
    identities &&
    [...identities.legacy, ...identities.recipe].some(({ artistId }) => artistId === null);
  const linked = lineup?.linkedAnnouncement;
  const recipeFacts = {
    ...lineupEdition?.recipe.observed,
    ...(linked && {
      startDate: linked.startDate,
      endDate: linked.endDate,
      ticketsUrl: linked.ticketsUrl,
    }),
    ...(lineup && { lineup: lineup.value }),
    ...(headliners && { headliners: headliners.value }),
    ...(plan && plan.status !== "blocked" && { reviewedArtistClaims: plan.artistClaims }),
    ...(plan &&
      plan.status !== "blocked" &&
      plan.proposedArtistCreations && {
        proposedArtistCreations: plan.proposedArtistCreations,
      }),
    ...(organizerName && { organizerName: organizerName.value }),
  };
  const comparison = compareMigrationProjections(
    {
      snapshot,
      implementation: { adapter: "legacyDispatcher", revision: revisions.legacy },
      extraction: {
        facts: {
          ...legacyFacts,
          ...(identities && { lineupArtistIds: identities.legacy.map(({ artistId }) => artistId) }),
        },
        evidence: {
          fields: evidence,
          observedEditionYears,
          fieldEditionYears: fieldEditionYears ?? {},
        },
        assertionScope: {
          lineupScope: lineupScope ?? null,
          artistListMode: artistListMode ?? null,
        },
        completeness: { roster: "notEstablished" },
        conflicts: warnings,
        omissions: Object.keys(recipeFacts).filter((field) => !Object.hasOwn(legacyFacts, field)),
      },
      decision: {
        changes: legacy.decision.changes,
        reviewReasons: legacy.decision.reviewReasons,
        publicationEligibility: legacy.decision.publishable,
        proposedDownstreamWork: legacyDownstreamWork,
      },
    },
    {
      snapshot,
      implementation: {
        adapter: "sealedRecipeReplay",
        revision: revisions.recipe + ":" + pairSha256,
      },
      extraction: {
        facts: {
          ...recipeFacts,
          ...(identities && { lineupArtistIds: identities.recipe.map(({ artistId }) => artistId) }),
        },
        evidence: {
          observations: recipe.replay.observations,
          steps: recipe.replay.steps,
          reconciled: recipe.preview.batch.observations,
        },
        assertionScope: recipe.preview.batch.observations.flatMap((item) =>
          item.kind === "artist"
            ? [{ assertion: item.assertion, billing: item.value.billingClaim }]
            : [],
        ),
        completeness: {
          collection: recipe.preview.requiredCollectionComplete,
          roster: "notEstablished",
        },
        conflicts: recipe.preview.review,
        omissions: Object.keys(legacyFacts).filter((field) => !Object.hasOwn(recipeFacts, field)),
      },
      decision: {
        changes: groupedPlan
          ? []
          : recipe.headlinerPlan
            ? {
                ordinaryLineup: plan && plan.status !== "blocked" ? plan.additions : [],
                headliners: recipe.headlinerPlan,
              }
            : comparedRecipeChanges,
        reviewReasons: groupedPlan
          ? groupedPlan.status === "blocked"
            ? [groupedPlan.reason]
            : []
          : plan
            ? plan.status === "blocked"
              ? [plan.reason]
              : []
            : recipe.preview.review.map(({ reason }) => reason),
        publicationEligibility: groupedPlan ? false : plan ? plan.status : "notEvaluated",
        proposedDownstreamWork: recipeDownstreamWork,
      },
    },
    dispositions,
  );
  return {
    comparison,
    migrationStatus: "blocked" as const,
    runtime: process.version,
    observedFields: {
      legacy: Object.keys(legacyFacts).sort(),
      recipe: Object.keys(recipeFacts).sort(),
    },
    inventoryFamily: "singleDocumentCatalogue",
    ...(lineupEdition && {
      lineupEdition: {
        ...lineupEdition,
        legacyPolicyPublishable: legacy.decision.publishable,
        legacyPublicationEligible,
        downstreamWork: {
          legacy: legacyPublicationEligible ? legacyDownstreamWork : "noEligiblePublication",
          recipe: recipeDownstreamWork,
        },
      },
    }),
    recipeLineupDecision: plan?.status ?? "notEvaluated",
    ...(groupedPlan && { recipeGroupedLineupDecision: groupedPlan }),
    ...(recipe.headlinerPlan && { recipeHeadlinerPlan: recipe.headlinerPlan }),
    lineupIdentities: identities,
    evidenceGaps: [
      "sourceWideCoverageNotEstablished",
      ...(missingIdentity ? ["lineupIdentityNotEstablished"] : []),
      ...(plan || groupedPlan
        ? ["recipeApplicationNotEvaluated"]
        : ["recipePublicationDecisionNotEvaluated"]),
      "downstreamProposalNotEvaluated",
    ],
  };
}

function projectScopedLineupChanges(
  plan: Extract<
    NonNullable<ReturnType<typeof projectReviewedLineup>>,
    { status: "additions" | "noChanges" }
  >,
  sourceOrder: string[],
  globalArtists: Case["artists"],
) {
  const selections = new Map(
    plan.artistClaims.flatMap((claim) =>
      claim.kind === "artist" && claim.value.identity.status === "resolved"
        ? [[claim.value.billingText, claim.value.identity.artistId] as const]
        : [],
    ),
  );
  const additions = new Set(plan.additions);
  const creations = new Map(plan.proposedArtistCreations?.map((row) => [row.billingText, row]));
  return sourceOrder.flatMap<MigrationJson>((billingText) => {
    const change = { kind: "artist_added", field: "lineup", reviewRequired: false };
    const proposed = creations.get(billingText);
    if (proposed) {
      const { officialActPath, ownerCount } = proposed;
      return [
        {
          ...change,
          after: billingText,
          proposedCanonicalCreation: { officialActPath, ownerCount },
        },
      ];
    }
    const selected = selections.get(billingText);
    if (!selected || !additions.has(selected)) return [];
    const artist = globalArtists.find(({ id }) => id === selected);
    if (!artist) throw new Error("Missing frozen artist for reviewed addition");
    return [{ ...change, after: artist.name }];
  });
}
