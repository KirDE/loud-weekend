import { z } from "zod";
import { archiveWatchProof } from "./archive-watch.ts";
import {
  captureAcquisition,
  captureTimestamp,
  MAX_RECIPE_CAPTURE_RETENTION_MS,
  supportsCaptureFormat,
  type Capture,
} from "./capture.ts";
import type { validateRecipePair } from "./schema.ts";
import { prepareRecipeCaptureSet, replaySealedRecipe } from "./sealed-replay.ts";

export const archiveSelectionEvidence = z.strictObject({
  version: z.literal(1),
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  expiresAt: captureTimestamp,
  acquisition: z
    .array(
      captureAcquisition.refine(
        ({ contentType }) => contentType === null || supportsCaptureFormat(contentType, "html"),
      ),
    )
    .length(1),
  expectedOutcome: archiveWatchProof,
});

export type ArchiveSelectionEvidence = z.infer<typeof archiveSelectionEvidence>;

const blocked = (reason: string) => ({ status: "blocked" as const, reason });

/** Rebuild the operator's reviewed direct acquisition against the immutable archive recipe. */
export function verifyArchiveSelection(
  { binding, recipe }: ReturnType<typeof validateRecipePair>,
  captures: readonly Capture[],
  { manifestSha256, expiresAt, acquisition, expectedOutcome }: ArchiveSelectionEvidence,
  now: string,
) {
  if (expiresAt <= now) return blocked("Archive selection evidence expired");
  if (captures.length !== 1 || !captures[0].body.trim())
    return blocked("Archive selection requires one non-empty direct capture");

  let sealed;
  try {
    sealed = prepareRecipeCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  } catch {
    return blocked("Invalid archive selection capture authority");
  }
  const { manifest, sha256 } = sealed;
  if (
    sha256 !== manifestSha256 ||
    manifest.version !== 2 ||
    manifest.documents.length !== 1 ||
    manifest.acquisitionFailures
  )
    return blocked("Invalid archive selection manifest");

  const [{ observedAt }] = manifest.documents;
  if (Date.parse(expiresAt) - Date.parse(observedAt) > MAX_RECIPE_CAPTURE_RETENTION_MS)
    return blocked("Archive selection capture exceeds retention");
  if (observedAt > now) return blocked("Archive evidence cannot be observed after activation");

  const replay = replaySealedRecipe(
    binding,
    recipe,
    manifestSha256,
    manifest,
    sealed.captures,
    now,
  );
  const observation = manifest.archiveWatch;
  if (replay.status !== "replayed" || !replay.preview.requiredCollectionComplete || !observation)
    return blocked("Archive selection requires a sealed archive or review case");
  if (JSON.stringify(observation) !== JSON.stringify(expectedOutcome))
    return blocked("Archive selection outcome differs from the reviewed outcome");
  return { status: "verified" as const, documents: replay.preview.documents, observation };
}
