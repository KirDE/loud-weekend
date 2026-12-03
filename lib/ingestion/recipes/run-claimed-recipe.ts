import type { PrismaClient } from "@prisma/client";
import type { claimRecipeSourceLease } from "../lease.ts";
import { createRecipeAcquirer } from "./acquisition.ts";
import type { CaptureFailure } from "./capture.ts";
import {
  RECIPE_WORKER_LABEL,
  readWorkerRecipeDraft,
  storeWorkerRecipeCaptures,
} from "./capture-store.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import { stageWorkerRecipeReview } from "./review-staging.ts";
import { readSealedRecipeManifest } from "./sealed-replay.ts";

type Claim = NonNullable<Awaited<ReturnType<typeof claimRecipeSourceLease>>>;

function originDenial(failures: CaptureFailure[]) {
  // A published shared pause takes precedence over the generic busy retry.
  return (
    failures.find(({ reason }) => reason === "originPaused") ??
    failures.find(({ reason }) => reason === "originBusy")
  );
}

/** Execute only the immutable pair returned by the native claim; never fall back to a legacy parser. */
export async function runClaimedRecipe(
  db: PrismaClient,
  { lease, pin }: Claim,
  input: { sourceCommit: string; trigger: "SCHEDULE" | "MANUAL" },
  requestForBinding = createNativeRecipeRequest,
) {
  const worker = { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt };
  const scope = { sourceId: pin.sourceId, revision: pin.revision };
  const { binding, recipe } = await readWorkerRecipeDraft(db, scope, worker);
  async function stageOrDefer(captureId: string, failures: CaptureFailure[]) {
    const denial = originDenial(failures);
    // Keep diagnostic evidence without promoting a locally deferred collection to review.
    if (denial) return { status: "deferred" as const, denial, captureId, failures };
    const staging = await stageWorkerRecipeReview(db, { ...input, captureId, worker });
    return { ...staging, captureId, failures };
  }
  // Capture storage commits before the pending candidate. Resume that exact
  // sealed input after an interrupted handoff instead of fetching a second copy.
  const stored = await db.importerRecipeCaptureRun.findUnique({
    where: { pinId: worker.id, recordedBy: RECIPE_WORKER_LABEL },
    select: { id: true, manifest: true, manifestSha256: true },
  });
  if (stored) {
    const manifest = readSealedRecipeManifest(stored.manifest, stored.manifestSha256);
    if (!manifest) throw new Error("Stored recipe capture manifest is invalid");
    const failures = (manifest.version === 2 ? manifest.acquisitionFailures : undefined) ?? [];
    return { ...(await stageOrDefer(stored.id, failures)), resumed: true as const };
  }
  const acquire = createRecipeAcquirer(
    requestForBinding(binding),
    Date.now,
    createPostgresRecipeOriginBudget(db),
  );
  const { captures, acquisition, failures } = await acquire(binding, recipe);
  if (!captures.length) {
    const denial = originDenial(failures);
    return denial
      ? { status: "deferred" as const, denial, failures }
      : { status: "noCapture" as const, failures };
  }

  const capture = await storeWorkerRecipeCaptures(
    db,
    scope,
    captures,
    worker,
    acquisition,
    failures,
  );
  // This boundary does not complete the lease or set freshness. Collection and
  // review disposition are separate, including optional transport failures.
  return stageOrDefer(capture.id, failures);
}
