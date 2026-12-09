import { z } from "zod";
import { migrationDigest } from "../recipe-migration-parity.ts";
import {
  captureAcquisition,
  captureTimestamp,
  MAX_RECIPE_CAPTURE_RETENTION_MS,
  supportsCaptureFormat,
  type Capture,
} from "./capture.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { projectLinkedAdmissionChanges } from "./review-linked-admission-plan.ts";
import type { validateRecipePair } from "./schema.ts";
import { prepareRecipeCaptureSet, replaySealedRecipe } from "./sealed-replay.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const admissionSelectionEvidence = z.strictObject({
  version: z.literal(1),
  manifestSha256: digest,
  baselineSha256: digest,
  expiresAt: captureTimestamp,
  acquisition: z
    .array(
      captureAcquisition.refine(
        ({ contentType }) => contentType === null || supportsCaptureFormat(contentType, "html"),
      ),
    )
    .length(2),
});

export type AdmissionSelectionEvidence = z.infer<typeof admissionSelectionEvidence>;

const blocked = (reason: string) => ({ status: "blocked" as const, reason });

/** Rebuild the authorized retained proof against the exact locked catalogue baseline. */
export function verifyAdmissionSelection(
  { binding, recipe }: ReturnType<typeof validateRecipePair>,
  captures: readonly Capture[],
  { manifestSha256, baselineSha256, expiresAt, acquisition }: AdmissionSelectionEvidence,
  baseline: RecipeCatalogueContext,
  now: string,
) {
  if (baseline.version !== 4 || migrationDigest(baseline) !== baselineSha256)
    return blocked("Linked admission catalogue baseline changed");
  if (expiresAt <= now) return blocked("Linked admission selection evidence expired");

  let sealed;
  try {
    sealed = prepareRecipeCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  } catch {
    return blocked("Invalid linked admission capture authority");
  }
  const { manifest, sha256 } = sealed;
  if (
    sha256 !== manifestSha256 ||
    manifest.version !== 2 ||
    manifest.documents.length !== 2 ||
    manifest.documents.some(
      ({ observedAt }) =>
        Date.parse(expiresAt) - Date.parse(observedAt) > MAX_RECIPE_CAPTURE_RETENTION_MS,
    )
  )
    return blocked("Invalid linked admission selection manifest");
  if (manifest.documents.some(({ observedAt }) => observedAt > now))
    return blocked("Linked admission evidence cannot be observed after activation");

  const replay = replaySealedRecipe(
    binding,
    recipe,
    manifestSha256,
    manifest,
    sealed.captures,
    now,
  );
  const observation = manifest.linkedAdmission;
  if (
    replay.status !== "replayed" ||
    !observation?.child ||
    observation.link?.outcome !== "approved" ||
    observation.child.stock === "unknown"
  )
    return blocked("Linked admission selection requires complete entry and child evidence");

  const plan = projectLinkedAdmissionChanges({ baseline, observation, preview: replay.preview });
  if (plan.status !== "planned" || plan.changes.length !== 0)
    return blocked("Linked admission selection needs a verified no-change case");
  return { status: "verified" as const, documents: replay.preview.documents, observation };
}
