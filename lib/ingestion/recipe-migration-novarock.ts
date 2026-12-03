import { isDeepStrictEqual } from "node:util";
import type { AliasArtist } from "../catalog/artist-aliases.ts";
import type { Festival } from "../domain/festival.ts";
import { novarockTicketsUrl, usesNovarockDocuments } from "./adapters/novarock.ts";
import {
  readNovarockRecipeBilling,
  readNovarockRecipeStock,
} from "./adapters/novarock-recipe-evidence.ts";
import { diffFestival } from "./diff.ts";
import { extractFestivalCandidate } from "./extract.ts";
import { fetchSource } from "./fetch.ts";
import { evaluateCandidate } from "./policy.ts";
import { projectNovarockLineup, type OfflineReviewedLineup } from "./recipe-migration-lineup.ts";
import { migrationDigest, resolveMigrationLineupLabels } from "./recipe-migration-parity.ts";
import { reconcileRecipeObservations } from "./recipe-reconciliation.ts";
import { createRecipeAcquirer } from "./recipes/acquisition.ts";
import { captureTimestamp, sha256Text } from "./recipes/capture.ts";
import { reconcileSealedRecipeReview } from "./recipes/review-observations.ts";
import { prepareRecipeCaptureSet, replaySealedRecipe } from "./recipes/sealed-replay.ts";
import { MAX_DOCUMENT_BYTES, validateRecipePair } from "./recipes/schema.ts";
import { INGESTION_SCHEMA_VERSION, type FestivalSource } from "./types.ts";

type RetainedResponse = {
  url: string;
  status: number;
  contentType: string | null;
  body: string;
  /** Read from the independent evidence receipt, never inferred from the bytes being tested. */
  expectedSha256: string;
};

type Input = {
  sourceId: string;
  editionId: string;
  source: FestivalSource;
  baseline: Festival;
  artists: AliasArtist[];
  binding: unknown;
  recipe: unknown;
  responses: readonly RetainedResponse[];
  reviewedLineup?: OfflineReviewedLineup;
  ticketReviewIntent?: unknown;
  observedAt: string;
  replayAt: string;
  expiresAt: string;
};

const ticketFields = new Set(["ticketStatus", "ticketsUrl"]);

/** Compare transport and extraction offline. There is deliberately no publication or cutover verdict. */
export async function replayNovarockMigrationCase(input: Input) {
  const {
    sourceId,
    editionId,
    source,
    baseline,
    binding,
    recipe,
    observedAt,
    replayAt,
    expiresAt,
  } = input;
  if (
    !sourceId ||
    !editionId ||
    !source.enabled ||
    !usesNovarockDocuments(source) ||
    source.headers ||
    source.editionYear !== baseline.editionYear ||
    source.festivalSlug !== baseline.slug
  )
    throw new Error("Expected the exact Nova Rock lineup binding and matching edition baseline");

  for (const clock of [observedAt, replayAt, expiresAt]) captureTimestamp.parse(clock);
  if (observedAt > replayAt || replayAt >= expiresAt) throw new Error("Invalid replay window");

  const { binding: pinned, recipe: graph } = validateRecipePair(binding, recipe);
  const ticketStep = graph.steps[1];
  if (
    pinned.origin + pinned.entryPath !== source.url ||
    pinned.editionYear !== source.editionYear ||
    graph.steps.length !== 2 ||
    graph.steps[0].format !== "html" ||
    ticketStep.format !== "html" ||
    ticketStep.access.kind !== "link" ||
    pinned.origin + ticketStep.access.targetPath !== novarockTicketsUrl ||
    ticketStep.required === false
  )
    throw new Error("Nova Rock recipe must require the exact lineup and ticket routes");

  const responses = new Map(input.responses.map((response) => [response.url, response]));
  if (
    input.responses.length !== 2 ||
    responses.size !== 2 ||
    !responses.has(source.url) ||
    !responses.has(novarockTicketsUrl)
  )
    throw new Error("Expected one retained response per configured route");

  for (const { body, expectedSha256, status } of responses.values()) {
    if (
      !Number.isInteger(status) ||
      (status !== 200 && (status < 400 || status > 599)) ||
      !body.isWellFormed() ||
      Buffer.byteLength(body) > MAX_DOCUMENT_BYTES ||
      sha256Text(body) !== expectedSha256
    )
      throw new Error("Invalid or unpinned retained response");
  }

  // No fallback transport. Check unexpected calls outside the recipe acquirer's catch boundary.
  const unexpected = new Set<string>();
  const transport = (requests: string[]) => async (target: URL | Request | string) => {
    const url = target instanceof Request ? target.url : String(target);
    requests.push(url);
    const retained = responses.get(url);
    if (!retained) {
      unexpected.add(url);
      throw new Error("Unrecorded fixture request");
    }
    const { body, status, contentType } = retained;
    return new Response(new TextEncoder().encode(body), {
      status,
      ...(contentType && { headers: { "content-type": contentType } }),
    });
  };

  const legacyRequests: string[] = [];
  const recipeRequests: string[] = [];
  const { response } = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: transport(legacyRequests),
  });
  const acquire = createRecipeAcquirer(transport(recipeRequests), () => Date.parse(observedAt));
  const { captures, acquisition, failures } = await acquire(binding, recipe);
  if (unexpected.size) throw new Error("Unrecorded fixture request");

  const sealed = prepareRecipeCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
    failures,
  );
  const replay = replaySealedRecipe(
    binding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    captures,
    replayAt,
  );
  if (replay.status !== "replayed") throw new Error("Sealed Nova Rock inputs did not replay");
  const extraction = response.ok
    ? extractFestivalCandidate(await response.text(), source, observedAt)
    : null;
  const decision = extraction ? evaluateCandidate(baseline, extraction, input.artists) : null;

  const review = reconcileSealedRecipeReview({
    captureId: sealed.sha256,
    attempt: { sourceId, editionId },
    preview: replay.preview,
  });
  const ticketResult = replay.preview.steps[1];
  const ticketCapture = sealed.captures.find(({ url }) => url === novarockTicketsUrl);
  const stock =
    replay.preview.requiredCollectionComplete &&
    ticketResult.outcome === "collected" &&
    ticketCapture
      ? {
          ...readNovarockRecipeStock(ticketCapture.body, pinned.editionYear),
          editionYear: pinned.editionYear,
          evidence: ticketResult.evidence,
        }
      : null;
  // Keep the diagnostic stock claim separate from the operational lineup review.
  const ticketReview = reconcileRecipeObservations({
    ...review.batch,
    observations:
      stock && stock.status !== "unproven"
        ? [
            {
              kind: "productStock",
              value: {
                namespace: source.festivalSlug,
                productId: `festivalpass-${stock.editionYear}`,
                scope: "ordinaryAdmission",
                stock: stock.status === "sold_out" ? "soldOut" : "available",
              },
              evidence: {
                ...stock.location,
                stepId: stock.evidence.stepId,
                observedYears: [stock.editionYear],
                rawValue:
                  stock.status === "sold_out" ? stock.notice : `${stock.price} ${stock.currency}`,
              },
            },
          ]
        : [],
  });
  const supportedStock = ticketReview.supported.flat().find(({ kind }) => kind === "productStock");
  const recipeStock =
    supportedStock?.kind === "productStock"
      ? supportedStock.value.stock === "soldOut"
        ? "sold_out"
        : "available"
      : null;
  const legacyChanges = decision?.changes.filter(({ field }) => ticketFields.has(field)) ?? null;
  const recipeChanges = stock
    ? diffFestival(baseline, {
        schemaVersion: INGESTION_SCHEMA_VERSION,
        festivalSlug: source.festivalSlug,
        sourceUrl: novarockTicketsUrl,
        fetchedAt: stock.evidence.observedAt,
        observedEditionYears: [stock.editionYear],
        warnings: [],
        evidence: [],
        ...(recipeStock && {
          ticketStatus: recipeStock,
          ticketsUrl: novarockTicketsUrl,
        }),
      }).filter(({ field }) => ticketFields.has(field))
    : null;
  const legacyStock = extraction?.ticketStatus ?? null;
  const sameHttpFailure =
    !response.ok &&
    replay.acquisitionFailures?.some(
      (failure) => failure.reason === "http" && failure.status === response.status,
    );
  const ticketComparison = {
    outcome:
      !legacyChanges || !recipeChanges
        ? sameHttpFailure
          ? "matchingHttpFailure"
          : "collectionIncomplete"
        : legacyStock !== recipeStock ||
            migrationDigest(legacyChanges) !== migrationDigest(recipeChanges)
          ? "different"
          : recipeStock
            ? "matchingStockDecision"
            : "bothUnproven",
    legacyStock,
    legacyChanges,
    recipeChanges,
  };

  const lineupObservation = replay.preview.observations.lineup;
  const lineupCapture = sealed.captures.find(({ url }) => url === source.url);
  const billing =
    lineupObservation && lineupCapture
      ? readNovarockRecipeBilling(
          lineupCapture.body,
          lineupObservation.items.map(({ value }) => value),
        )
      : null;
  const recipeBilling = billing
    ? resolveMigrationLineupLabels(
        billing.map(({ label }) => label),
        input.artists,
      ).map((identity, index) => ({ ...identity, ...billing[index] }))
    : null;
  const legacyBilling =
    extraction?.headliners && extraction.lineup
      ? [
          ...resolveMigrationLineupLabels(extraction.headliners, input.artists).map((identity) => ({
            ...identity,
            billing: "headliner",
          })),
          ...resolveMigrationLineupLabels(extraction.lineup, input.artists).map((identity) => ({
            ...identity,
            billing: "support",
          })),
        ]
      : null;
  const billingKeys = (claims: NonNullable<typeof legacyBilling>) =>
    claims
      .map(({ artistId, label, billing }) =>
        JSON.stringify([billing, artistId ? ["id", artistId] : ["label", label]]),
      )
      .sort();
  const billingOutcome =
    !legacyBilling || !recipeBilling
      ? "incomplete"
      : migrationDigest(billingKeys(legacyBilling)) !== migrationDigest(billingKeys(recipeBilling))
        ? "different"
        : [...legacyBilling, ...recipeBilling].some(({ artistId }) => !artistId)
          ? "identitiesUnproven"
          : "matchingObservedBilling";
  const billingComparison = {
    outcome: billingOutcome,
    legacy: legacyBilling,
    recipe: recipeBilling,
    recipeEvidence: recipeBilling ? lineupObservation?.evidence : null,
  };

  const lineupPlan = projectNovarockLineup(input, review.batch, sealed.sha256, recipeBilling);
  const legacyLineupChanges =
    decision?.changes.filter(({ field }) => field === "headliners" || field === "lineup") ?? null;
  const legacySupportIds = resolveMigrationLineupLabels(
    legacyLineupChanges?.flatMap(({ kind, after }) =>
      kind === "artist_added" && after ? [after] : [],
    ) ?? [],
    input.artists,
  ).map(({ artistId }) => artistId);
  const matchingLineupAdditions =
    lineupPlan &&
    lineupPlan.status !== "blocked" &&
    legacyLineupChanges &&
    billingOutcome === "matchingObservedBilling" &&
    legacySupportIds.length === legacyLineupChanges.length
      ? migrationDigest(legacySupportIds.sort()) ===
        migrationDigest([...lineupPlan.additions].sort())
      : null;

  const baselineDigest = migrationDigest({
    sourceId,
    editionId,
    source,
    baseline,
    artists: input.artists,
    reviewedLineup: input.reviewedLineup ?? null,
  });
  const ticketStepReceipt = ticketReview.batch.steps.find(
    ({ stepId }) => stepId === supportedStock?.evidence.stepId,
  );
  // This is a digest of a fixture candidate, not an ID or approval in the live ingestion store.
  const ticketReviewTarget =
    ticketStepReceipt?.outcome === "collected" && supportedStock && recipeChanges
      ? {
          action: "offline.recipe.review-ticket-stock.v1" as const,
          sourceId,
          editionId,
          editionYear: pinned.editionYear,
          manifestSha256: sealed.sha256,
          captureId: ticketStepReceipt.capture.captureId,
          baselineSha256: baselineDigest,
          candidateSha256: migrationDigest({
            claim: supportedStock,
            capture: ticketStepReceipt.capture,
            changes: recipeChanges,
          }),
        }
      : null;
  const ticketIntentMatch = !ticketReviewTarget
    ? "stockUnproven"
    : input.ticketReviewIntent === undefined
      ? "notSubmitted"
      : isDeepStrictEqual(input.ticketReviewIntent, ticketReviewTarget)
        ? "exactFixtureMatch"
        : "intentMismatch";
  return {
    sourceId,
    editionId,
    runtime: process.version,
    inputDigest: migrationDigest({
      responses: [...responses.values()]
        .map(({ body: _body, ...receipt }) => receipt)
        .sort((a, b) => a.url.localeCompare(b.url)),
      observedAt,
      replayAt,
      expiresAt,
    }),
    baselineDigest,
    migrationStatus: "blocked" as const,
    legacy: { requests: legacyRequests, status: response.status, extraction, decision },
    recipe: {
      requests: recipeRequests,
      manifest: sealed.manifest,
      ...replay,
      review,
      stock,
      ticketReview,
      ticketReviewTarget,
      ticketIntentMatch,
    },
    ticketComparison,
    billingComparison: {
      ...billingComparison,
      lineupPlan,
      legacyLineupChanges,
      matchingLineupAdditions,
    },
    evidenceGaps: [
      "approvedRetainedCasesAndGlobalIdentityIndexNotEstablished",
      ...(lineupPlan && lineupPlan.status !== "blocked"
        ? []
        : ["recipeBillingReviewDecisionNotEstablished"]),
      "publicationAndDownstreamEffectsNotEvaluated",
    ],
  };
}
