import type { Prisma, PrismaClient } from "@prisma/client";
import {
  completeRecipeSourceLease,
  releaseOwnedSourceLease,
  type SourceLeaseCompletion,
} from "../lease.ts";
import { FAILURE_NOTICE_AFTER } from "../failure-policy.ts";
import { refreshLineupDays } from "../lineup-days.ts";
import type { RecipeTransport } from "./acquisition.ts";
import { recordFailedArchiveCheck } from "./archive-watch-attempts.ts";
import { type AttemptMeter, meterAttempt, recordAttemptCost } from "./attempt-cost.ts";
import { CaptureQuotaError, RECIPE_WORKER_LABEL } from "./capture-store.ts";
import {
  completeEarlyObservation,
  recordEarlyObservationPause,
} from "./early-observation-receipt.ts";
import { queueRecipeImportEvent } from "./import-event.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { nativeProgramFailureAction } from "./program-repair-event.ts";
import { completeStagedRecipeReview } from "./review-staging.ts";
import { runClaimedRecipe } from "./run-claimed-recipe.ts";
import { databaseOf } from "../../database.ts";
import { within } from "../../transaction-bridge.ts";

// Storage pressure can last until expiry. Avoid reacquiring large inputs on every scheduler tick.
const CAPTURE_QUOTA_RETRY_MS = 60 * 60_000;
const LOCAL_RETRY_MS = 30_000;
export const collectionFailureAction = "ingestion.recipe.collection-failed";

/** Stale inputs or a changed review fence are not failures of the source. */
class StaleRecipeInputError extends Error {}

type Claim = Parameters<typeof runClaimedRecipe>[1] & { earlyRequestId?: string };
type RunInput = Parameters<typeof runClaimedRecipe>[2];

/** Keep why a run failed, in the transaction that completes its lease. */
const recordCollectionFailure = (
  tx: Prisma.TransactionClient,
  { sourceId, attemptId, generation, revision }: Claim["pin"],
  createdAt: Date,
  cause: Prisma.InputJsonObject,
) =>
  tx.adminAuditEntry.create({
    data: {
      actorLabel: RECIPE_WORKER_LABEL,
      action: collectionFailureAction,
      resourceKey: sourceId,
      createdAt,
      metadata: { attemptPinId: attemptId, generation, revision, ...cause },
    },
  });

/** Only the type and code: a message can quote an address or page text. */
function errorCause(error: unknown) {
  if (!(error instanceof Error)) return { name: "unknown" };
  const { name, code } = error as Error & { code?: unknown };
  return { name, ...(typeof code === "string" && { code }) };
}

/** Run one already-claimed recipe and record what the live run used. */
export async function executeDueRecipe(
  db: PrismaClient,
  claim: Claim,
  input: RunInput,
  requestForBinding: RecipeTransport = createNativeRecipeRequest,
) {
  const meter = meterAttempt(requestForBinding);
  try {
    const result = await dispatchDueRecipe(db, claim, input, meter);
    meter.outcome = result.status;
    if ("reason" in result) meter.reason ??= result.reason;
    if (result.status !== "failed" && result.status !== "deferred")
      // The check is complete by now. A problem with the days must not turn it into a failed one.
      await refreshLineupDays(db, claim.pin).catch(() => console.error("lineup_days_not_recorded"));
    return result;
  } finally {
    await recordAttemptCost(databaseOf(db), claim.pin.attemptId, meter);
  }
}

/** Acknowledge only the original fenced lease of the claim. */
async function dispatchDueRecipe(
  db: PrismaClient,
  claim: Claim,
  input: RunInput,
  meter: AttemptMeter,
) {
  const { lease, pin, earlyRequestId, adminRefresh } = claim;
  try {
    const result = await runClaimedRecipe(db, claim, input, meter.requestForBinding).catch(
      (error: unknown) => {
        // The host parser cannot process this page. The engine reports its limits as RangeError.
        if (error instanceof RangeError)
          return {
            status: "blocked",
            reason: "unprocessablePage",
            collectionOutcome: "parser_error",
            failures: [{ reason: "unprocessablePage" }],
          } as const;
        if (!(error instanceof CaptureQuotaError)) throw error;
        const retryAt = Date.now() + CAPTURE_QUOTA_RETRY_MS;
        return { status: "deferred", denial: { reason: "captureQuota", retryAt } } as const;
      },
    );
    if (result.status === "datesAcknowledged") return { status: "unchanged" as const };
    if (result.status === "candidateAcknowledged")
      return result.publicationId
        ? { status: "published" as const, publicationId: result.publicationId }
        : { status: "unchanged" as const };
    if (result.status === "staged") {
      const completed = await completeStagedRecipeReview(db, {
        captureId: result.captureId,
        candidateId: result.candidateId,
        worker: { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt },
        earlyRequestId,
        adminRefresh,
      });
      if (completed.status === "completed")
        return {
          status: "reviewPending" as const,
          ...(adminRefresh && { candidateId: result.candidateId }),
        };
      throw new StaleRecipeInputError("Recipe review handoff is no longer current");
    }

    const now = new Date();
    if (result.status === "deferred") {
      const { denial } = result;
      // Local contention isn't a source failure, even after a document was collected.
      // Long shared pauses are checked at most weekly without bypassing the budget.
      const retryAt = new Date(
        denial.reason === "originPaused" || denial.reason === "captureQuota"
          ? Math.min(now.getTime() + 7 * 86400_000, Math.max(now.getTime() + 1000, denial.retryAt))
          : now.getTime() + LOCAL_RETRY_MS,
      );
      const completion = { ...lease, now, outcome: "deferred" as const, retryAt };
      const acknowledged = earlyRequestId
        ? await databaseOf(db).transaction((tx) =>
            completeEarlyObservation(tx, earlyRequestId, completion, pin, {
              reason: denial.reason,
            }),
          )
        : adminRefresh || denial.reason === "captureQuota"
          ? await databaseOf(db).transaction(async (tx) => {
              if (!(await completeRecipeSourceLease(tx, completion, pin))) return false;
              await recordEarlyObservationPause(tx, pin.sourceId, retryAt.toISOString());
              return true;
            })
          : await completeRecipeSourceLease(databaseOf(db), completion, pin);
      if (!acknowledged) throw new Error("Recipe deferral lost its lease");
      return { status: "deferred" as const, reason: denial.reason };
    }

    const outcome =
      result.status === "noCapture"
        ? "fetch_error"
        : "collectionOutcome" in result
          ? (["fetch_error", "parser_error"] as const).find(
              (outcome) => outcome === result.collectionOutcome,
            )
          : undefined;
    if (!outcome) throw new StaleRecipeInputError("Recipe review staging is no longer applicable");
    const [cause] = ("failures" in result && result.failures) || [];
    meter.reason = cause?.reason ?? (result.status === "blocked" ? result.reason : undefined);
    const dateMismatch =
      result.status === "blocked" && result.reason === "recipeEditionDatesMismatch";
    const reason = dateMismatch ? result.reason : outcome;
    const acknowledgeFailure = async (tx: Prisma.TransactionClient) => {
      const completion: SourceLeaseCompletion = { ...lease, now, outcome };
      const acknowledged = earlyRequestId
        ? await completeEarlyObservation(await within(tx), earlyRequestId, completion, pin, {
            reason,
          })
        : await completeRecipeSourceLease(await within(tx), completion, pin);
      if (!acknowledged) throw new Error("Recipe failure lost its lease");
    };
    const acknowledgeWithCause = async (tx: Prisma.TransactionClient) => {
      await acknowledgeFailure(tx);
      await recordCollectionFailure(tx, pin, now, {
        outcome,
        ...(result.status === "blocked" && { reason: result.reason }),
        failures: "failures" in result ? result.failures : [],
      });
    };
    if (adminRefresh) await db.$transaction(acknowledgeWithCause);
    else if (result.status === "noCapture" && "archiveWatchFailure" in result) {
      await db.$transaction(async (tx) => {
        await acknowledgeFailure(tx);
        await recordFailedArchiveCheck(await within(tx), {
          ...input,
          sourceId: pin.sourceId,
          attemptPinId: pin.attemptId,
          revision: pin.revision,
          generation: pin.generation,
          startedAt: lease.updatedAt,
          endedAt: now,
          failure: result.failures[0],
        });
      });
    } else if ("programFailure" in result && result.programFailure) {
      const failure = result.programFailure;
      await db.$transaction(async (tx) => {
        await acknowledgeFailure(tx);
        const audit = await tx.adminAuditEntry.create({
          data: {
            actorLabel: RECIPE_WORKER_LABEL,
            action: nativeProgramFailureAction,
            resourceKey: pin.sourceId,
            createdAt: now,
            metadata: {
              attemptPinId: pin.attemptId,
              generation: pin.generation,
              revision: pin.revision,
              ...failure,
            },
          },
          select: { id: true },
        });
        await queueRecipeImportEvent(
          await within(tx),
          {
            profile: "program-repair",
            notice: "parser_error",
            sourceId: pin.sourceId,
            attemptId: pin.attemptId,
            failureAuditId: audit.id,
          },
          now,
        );
      });
    } else if (dateMismatch) {
      await db.$transaction(async (tx) => {
        await acknowledgeFailure(tx);
        await queueRecipeImportEvent(
          await within(tx),
          {
            sourceId: pin.sourceId,
            attemptId: pin.attemptId,
            notice: "recipeEditionDatesMismatch",
            profile: "lineup",
          },
          now,
        );
      });
    } else {
      // Moved, blocked and relinked pages leave no capture to repair. Keep the typed cause,
      // and report a failure that outlives the short retries.
      await db.$transaction(async (tx) => {
        await acknowledgeWithCause(tx);
        const { consecutiveFailures } = await tx.festivalSource.findUniqueOrThrow({
          where: { id: pin.sourceId },
          select: { consecutiveFailures: true },
        });
        if (consecutiveFailures < FAILURE_NOTICE_AFTER) return;
        await queueRecipeImportEvent(
          await within(tx),
          { sourceId: pin.sourceId, attemptId: pin.attemptId, notice: outcome },
          now,
        );
      });
    }
    return { status: "failed" as const, reason: outcome };
  } catch (error) {
    // The queue is ordered by due time, so a scheduled source has to move behind the others.
    // Stale inputs retry soon. Any other error counts as a failed check with the native backoff.
    const now = new Date();
    const completion: SourceLeaseCompletion =
      error instanceof StaleRecipeInputError
        ? { ...lease, now, outcome: "deferred", retryAt: new Date(now.getTime() + LOCAL_RETRY_MS) }
        : { ...lease, now, outcome: "post_attempt_error" };
    const { outcome } = completion;
    const acknowledged =
      !earlyRequestId &&
      !adminRefresh &&
      (await db
        .$transaction(async (tx) => {
          if (!(await completeRecipeSourceLease(await within(tx), completion, pin))) return false;
          if (outcome === "post_attempt_error")
            await recordCollectionFailure(tx, pin, now, { outcome, error: errorCause(error) });
          return true;
        })
        .catch(() => false));
    // Otherwise release this owner only, without clearing a replacement or recording success.
    try {
      if (!acknowledged) await releaseOwnedSourceLease(databaseOf(db), lease);
    } catch {
      /* retain the dispatch error */
    }
    throw error;
  }
}
