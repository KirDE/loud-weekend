import type { PrismaClient } from "@prisma/client";
import { prepareFollowOnEdition } from "../follow-on-preparation.ts";
import type { AdminRecipeRefresh, claimRecipeSourceLease } from "../lease.ts";
import { createRecipeAcquirer } from "./acquisition.ts";
import { findSharedOriginDenial, type CaptureFailure } from "./capture.ts";
import {
  RECIPE_WORKER_LABEL,
  readWorkerRecipeDraft,
  storeWorkerRecipeCaptures,
} from "./capture-store.ts";
import { recipeImportEventProfile } from "./import-event.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import { stageWorkerRecipeReview } from "./review-staging.ts";
import { runClaimedProgram } from "./run-claimed-program.ts";
import { readSealedRecipeManifest } from "./sealed-replay.ts";

type Claim = NonNullable<Awaited<ReturnType<typeof claimRecipeSourceLease>>>;

/** Execute only the immutable pair returned by the native claim; never fall back to a legacy parser. */
export async function runClaimedRecipe(
  db: PrismaClient,
  claim: Claim & { earlyRequestId?: string; adminRefresh?: AdminRecipeRefresh },
  input: { sourceCommit: string; trigger: "SCHEDULE" | "MANUAL" },
  requestForBinding = createNativeRecipeRequest,
) {
  const { lease, pin, earlyRequestId, adminRefresh } = claim;
  const worker = { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt };
  if (pin.program) {
    const result = await runClaimedProgram(db, claim, requestForBinding);
    if (result.status === "captureUnavailable") {
      const { failures } = result;
      const denial = findSharedOriginDenial(failures);
      const { authority } = pin.program;
      const archiveOnly = "profile" in authority && authority.evidenceAuthority.archiveOnly;
      return denial
        ? { status: "deferred" as const, denial, failures }
        : {
            status: "noCapture" as const,
            failures,
            ...(archiveOnly && { archiveWatchFailure: true as const }),
          };
    }
    if (result.status === "captureInvalid")
      throw new Error("Sealed executable capture is no longer applicable");
    const { captureId } = result;
    if (result.status !== "verified") {
      return {
        status: "blocked" as const,
        collectionOutcome: "parser_error" as const,
        reason: result.reason,
        programFailure: { captureId, reason: result.reason },
      };
    }
    const staging = await stageWorkerRecipeReview(db, {
      ...input,
      captureId,
      worker,
      earlyRequestId,
      adminRefresh,
    });
    const dateDrift =
      staging.status === "blocked" && staging.reason === "recipeEditionDatesMismatch";
    return { ...staging, captureId, ...(dateDrift && { importEventProfile: "lineup" as const }) };
  }
  const scope = { sourceId: pin.sourceId, revision: pin.revision };
  const { binding, recipe } = await readWorkerRecipeDraft(db, scope, worker);
  const importEventProfile = recipeImportEventProfile(recipe);
  const failureEvent = importEventProfile ? { importEventProfile } : {};
  async function reconcileCapture(captureId: string, failures: CaptureFailure[], resumed = false) {
    const denial = findSharedOriginDenial(failures);
    if (denial && !resumed) return { status: "deferred" as const, denial, captureId, failures };
    // A prior worker may already have staged optional evidence before acknowledging
    // its lease. Finish that exact review handoff instead of orphaning the candidate.
    const staging = await stageWorkerRecipeReview(db, {
      ...input,
      captureId,
      worker,
      adminRefresh,
    });
    return denial && staging.status !== "staged"
      ? { status: "deferred" as const, denial, captureId, failures }
      : { ...staging, ...(staging.status === "blocked" && failureEvent), captureId, failures };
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
    return { ...(await reconcileCapture(stored.id, failures, true)), resumed: true as const };
  }
  const acquire = createRecipeAcquirer(
    requestForBinding(binding),
    Date.now,
    createPostgresRecipeOriginBudget(db),
  );
  const { captures, acquisition, failures } = await acquire(binding, recipe);
  if (!captures.length) {
    const denial = findSharedOriginDenial(failures);
    return denial
      ? { status: "deferred" as const, denial, failures }
      : {
          status: "noCapture" as const,
          ...failureEvent,
          failures,
          ...(recipe.steps[0].archiveWatch && { archiveWatchFailure: true as const }),
        };
  }

  await prepareFollowOnEdition(db, { ...scope, editionYear: binding.editionYear }, captures[0]);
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
  return reconcileCapture(capture.id, failures);
}
