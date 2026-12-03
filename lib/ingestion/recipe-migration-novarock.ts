import type { AliasArtist } from "../catalog/artist-aliases.ts";
import type { Festival } from "../domain/festival.ts";
import { novarockTicketsUrl, usesNovarockDocuments } from "./adapters/novarock.ts";
import { extractFestivalCandidate } from "./extract.ts";
import { fetchSource } from "./fetch.ts";
import { evaluateCandidate } from "./policy.ts";
import { migrationDigest } from "./recipe-migration-parity.ts";
import { createRecipeAcquirer } from "./recipes/acquisition.ts";
import { captureTimestamp, sha256Text } from "./recipes/capture.ts";
import { reconcileSealedRecipeReview } from "./recipes/review-observations.ts";
import { prepareRecipeCaptureSet, replaySealedRecipe } from "./recipes/sealed-replay.ts";
import { MAX_DOCUMENT_BYTES, validateRecipePair } from "./recipes/schema.ts";
import type { FestivalSource } from "./types.ts";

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
  observedAt: string;
  replayAt: string;
  expiresAt: string;
};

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
    baselineDigest: migrationDigest({
      sourceId,
      editionId,
      source,
      baseline,
      artists: input.artists,
    }),
    migrationStatus: "blocked" as const,
    legacy: { requests: legacyRequests, status: response.status, extraction, decision },
    recipe: { requests: recipeRequests, manifest: sealed.manifest, ...replay, review },
    evidenceGaps: [
      "recipeTicketOfferNotEvaluated",
      "recipeBillingAndIdentityDecisionNotEvaluated",
      "publicationAndDownstreamEffectsNotEvaluated",
    ],
  };
}
