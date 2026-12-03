import type { AliasArtist } from "../catalog/artist-aliases.ts";
import type { Festival } from "../domain/festival.ts";
import { extractFestivalCandidate } from "./extract.ts";
import { evaluateCandidate } from "./policy.ts";
import { reconcileSealedRecipeReview } from "./recipes/review-observations.ts";
import { prepareRecipeCaptureSet, replaySealedRecipe } from "./recipes/sealed-replay.ts";
import { validateRecipePair } from "./recipes/schema.ts";
import type { Capture } from "./recipes/capture.ts";
import type { FestivalSource } from "./types.ts";

type Case = {
  sourceId: string;
  editionId: string;
  source: FestivalSource;
  baseline: Festival;
  artists: AliasArtist[];
  binding: unknown;
  recipe: unknown;
  captures: readonly Capture[];
  expiresAt: string;
  replayAt: string;
};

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

  const pair = validateRecipePair(binding, recipe);
  const primaryUrl = pair.binding.origin + pair.binding.entryPath;
  if (primaryUrl !== (source.fetchUrl ?? source.url)) {
    throw new Error("Recipe and legacy entry URLs differ");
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
  return {
    sourceId,
    editionId,
    entry: {
      url: entry.url,
      observedAt: entry.observedAt,
      sha256: prepared.manifest.documents[0].sha256,
    },
    legacy: { extraction, decision },
    recipe: { replay: replay.preview, preview },
  };
}
