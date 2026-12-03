import type { PrismaClient } from "@prisma/client";
import { completeRecipeSourceLease, releaseOwnedSourceLease } from "../lease.ts";
import { completeStagedRecipeReview } from "./review-staging.ts";
import { runClaimedRecipe } from "./run-claimed-recipe.ts";

/** Dispatch one already-claimed recipe and acknowledge only its original fenced lease. */
export async function executeDueRecipe(
  db: PrismaClient,
  claim: Parameters<typeof runClaimedRecipe>[1],
  input: Parameters<typeof runClaimedRecipe>[2],
  requestForBinding?: Parameters<typeof runClaimedRecipe>[3],
) {
  const { lease, pin } = claim;
  try {
    const result = await runClaimedRecipe(db, claim, input, requestForBinding);
    if (result.status === "staged") {
      const completed = await completeStagedRecipeReview(db, {
        captureId: result.captureId,
        candidateId: result.candidateId,
        worker: { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt },
      });
      if (completed.status === "completed") {
        return completed.outcome === "success"
          ? { status: "reviewPending" as const }
          : { status: "partialReview" as const, reason: completed.outcome };
      }
      throw new Error("Recipe review handoff is no longer current");
    }

    const now = new Date();
    const [failure] = result.failures;
    if (
      result.status === "noCapture" &&
      (failure?.reason === "originBusy" || failure?.reason === "originPaused")
    ) {
      // No request ran. Preserve the existing failure episode and honor the shared
      // pause. Long pauses are checked at most weekly without bypassing the budget.
      const retryAt = new Date(
        failure.reason === "originPaused"
          ? Math.min(now.getTime() + 7 * 86400_000, Math.max(now.getTime() + 1000, failure.retryAt))
          : now.getTime() + 30_000,
      );
      if (
        !(await completeRecipeSourceLease(db, { ...lease, now, outcome: "deferred", retryAt }, pin))
      )
        throw new Error("Recipe deferral lost its lease");
      return { status: "deferred" as const, reason: failure.reason };
    }

    const outcome =
      result.status === "noCapture"
        ? "fetch_error"
        : "collectionOutcome" in result &&
            (result.collectionOutcome === "fetch_error" ||
              result.collectionOutcome === "parser_error")
          ? result.collectionOutcome
          : null;
    // Stale inputs or a changed review fence are not failures of the source.
    if (!outcome) throw new Error("Recipe review staging is no longer applicable");
    if (!(await completeRecipeSourceLease(db, { ...lease, now, outcome }, pin)))
      throw new Error("Recipe failure lost its lease");
    return { status: "failed" as const, reason: outcome };
  } catch (error) {
    // Unexpected infrastructure errors aren't source observations; release
    // this owner only, without clearing a replacement or recording success.
    try {
      await releaseOwnedSourceLease(db, lease);
    } catch {
      /* retain the dispatch error */
    }
    throw error;
  }
}
