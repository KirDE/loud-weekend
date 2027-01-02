import type { PrismaClient } from "@prisma/client";
import type { AdminRecipeRefresh, claimRecipeSourceLease } from "../lease.ts";
import { findSharedOriginDenial } from "./capture.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { stageWorkerRecipeReview } from "./review-staging.ts";
import { runClaimedProgram } from "./run-claimed-program.ts";
import { databaseOf } from "../../database.ts";

type Claim = NonNullable<Awaited<ReturnType<typeof claimRecipeSourceLease>>>;

/** Execute only the immutable pair returned by the native claim. */
export async function runClaimedRecipe(
  db: PrismaClient,
  claim: Claim & { earlyRequestId?: string; adminRefresh?: AdminRecipeRefresh },
  input: { sourceCommit: string; trigger: "SCHEDULE" | "MANUAL" },
  requestForBinding = createNativeRecipeRequest,
) {
  const { lease, pin, earlyRequestId, adminRefresh } = claim;
  const worker = { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt };
  const result = await runClaimedProgram(databaseOf(db), claim, requestForBinding);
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
  return { ...staging, captureId };
}
