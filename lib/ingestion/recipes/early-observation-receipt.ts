import type { DatabaseReader } from "../../database.ts";
import { z } from "zod";
import {
  completeRecipeSourceLease,
  type RecipeAttemptPin,
  type SourceLeaseCompletion,
} from "../lease.ts";
import { captureTimestamp } from "./capture.ts";
import { RecipeNotApplicableError } from "./drafts.ts";

export const firstCheckAction = "ingestion.recipe.first-check-scheduled";
const firstCheck = z.strictObject({
  sourceId: z.string(),
  editionId: z.string(),
  revision: z.int().positive(),
  generation: z.int().positive(),
  originalNextRunAt: captureTimestamp,
  scheduledAt: captureTimestamp,
  reason: z.string(),
});

const generationOf = z.object({ generation: z.number() });

/** Each selection has its own generation, and so at most one early first check. */
export async function readFirstCheck(tx: DatabaseReader, sourceId: string, generation: number) {
  const checks = await tx.orm.public.AdminAuditEntry.where({
    action: firstCheckAction,
    resourceKind: null,
    resourceKey: sourceId,
  })
    .select("id", "actorId", "metadata")
    .all();
  const [row, duplicate] = checks.filter(
    ({ metadata }) => generationOf.safeParse(metadata).data?.generation === generation,
  );
  if (!row) return null;
  const parsed = firstCheck.safeParse(row.metadata);
  if (duplicate || !parsed.success || parsed.data.sourceId !== sourceId)
    throw new RecipeNotApplicableError("Inconsistent first check receipt");
  return { ...parsed.data, auditId: row.id, actorId: row.actorId };
}

/** Under the activation and source locks, never carry an unclaimed early slot into a replacement. */
export async function restoreFirstCheck(tx: DatabaseReader, sourceId: string, generation: number) {
  const { FestivalSource, RecipeAttemptPin } = tx.orm.public;
  const receipt = await readFirstCheck(tx, sourceId, generation);
  if (!receipt || (await RecipeAttemptPin.where({ sourceId, generation }).select("id").first()))
    return;
  const count = await FestivalSource.where({
    id: sourceId,
    nextRunAt: new Date(receipt.scheduledAt),
  }).updateAndCount({ nextRunAt: new Date(receipt.originalNextRunAt) });
  if (count) return receipt.auditId;
}

const requestPrefix = "recipe-early-observation-";
export const earlyObservationKey = (requestId: string) => requestPrefix + requestId;
export const earlyObservationPauseKey = (sourceId: string) => requestPrefix + "pause-" + sourceId;

const receiptSchema = z.object({
  requestId: z.uuidv4(),
  intentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceId: z.string().min(1),
  editionId: z.string().min(1),
  revision: z.int().positive(),
  generation: z.int().positive(),
  attemptId: z.uuidv4(),
  claimedAt: captureTimestamp,
  originalNextRunAt: captureTimestamp,
  status: z.enum(["running", "unchanged", "reviewPending", "partialReview", "deferred", "failed"]),
  completedAt: captureTimestamp.optional(),
  candidateId: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  retryAt: captureTimestamp.optional(),
});
export type EarlyObservationReceipt = z.infer<typeof receiptSchema>;

export async function readEarlyObservationReceipt(tx: DatabaseReader, requestId: string) {
  const row = await tx.orm.public.OperationalState.where({
    key: earlyObservationKey(requestId),
  }).first();
  if (!row) return null;
  const parsed = receiptSchema.parse(row.payload);
  if (parsed.requestId !== requestId)
    throw new Error("Early observation receipt does not match request");
  return parsed;
}

/** Complete only the lease owned by this durable request, together with its result. */
export async function completeEarlyObservation(
  tx: DatabaseReader,
  requestId: string,
  attempt: SourceLeaseCompletion,
  pin: RecipeAttemptPin,
  { candidateId, reason }: { candidateId?: string; reason?: string } = {},
) {
  const receipt = await readEarlyObservationReceipt(tx, requestId);
  if (
    receipt?.status !== "running" ||
    receipt.attemptId !== pin.attemptId ||
    receipt.sourceId !== pin.sourceId ||
    receipt.revision !== pin.revision ||
    receipt.generation !== pin.generation ||
    receipt.claimedAt !== attempt.updatedAt.toISOString()
  ) {
    return false;
  }
  // A local storage refusal must not pull a future healthy cadence slot forward.
  const original = new Date(receipt.originalNextRunAt);
  const completion =
    attempt.outcome === "deferred" && reason === "captureQuota" && original > attempt.retryAt
      ? { ...attempt, retryAt: original }
      : attempt;
  if (!(await completeRecipeSourceLease(tx, completion, pin, candidateId, original))) return false;

  const { FestivalSource, OperationalState } = tx.orm.public;
  const { outcome, now } = completion;
  const status =
    outcome === "deferred"
      ? "deferred"
      : candidateId
        ? "reviewPending"
        : outcome === "success"
          ? "unchanged"
          : "failed";
  const retryAt =
    outcome === "deferred"
      ? completion.retryAt.toISOString()
      : outcome !== "success"
        ? (
            await FestivalSource.where({ id: pin.sourceId }).select("nextRunAt").firstOrThrow()
          ).nextRunAt?.toISOString()
        : undefined;
  await OperationalState.where({ key: earlyObservationKey(requestId) }).updateAll({
    payload: {
      ...receipt,
      status,
      completedAt: now.toISOString(),
      ...(candidateId && { candidateId }),
      ...(reason && { reason }),
      ...(retryAt && { retryAt }),
    },
  });
  if (outcome === "deferred" && retryAt) {
    await recordEarlyObservationPause(tx, pin.sourceId, retryAt);
  }
  return true;
}

export async function readEarlyObservationPause(tx: DatabaseReader, sourceId: string, now: Date) {
  const pause = await tx.orm.public.OperationalState.where({
    key: earlyObservationPauseKey(sourceId),
  }).first();
  if (!pause) return;
  const { retryAt } = z.object({ retryAt: captureTimestamp }).parse(pause.payload);
  if (retryAt > now.toISOString()) return retryAt;
}

/** All manual entry points must respect the same native retry deadline. */
export async function recordEarlyObservationPause(
  tx: DatabaseReader,
  sourceId: string,
  retryAt: string,
) {
  const key = earlyObservationPauseKey(sourceId);
  const payload = { retryAt };
  await tx.orm.public.OperationalState.upsert({
    create: { key, payload },
    update: { payload },
    conflictOn: ["key"],
  });
}
