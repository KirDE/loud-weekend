import type { Prisma } from "@prisma/client";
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

/** Each selection has its own generation, and so at most one early first check. */
export async function readFirstCheck(
  tx: Prisma.TransactionClient,
  sourceId: string,
  generation: number,
) {
  const [row, duplicate] = await tx.adminAuditEntry.findMany({
    where: {
      action: firstCheckAction,
      resourceKind: null,
      resourceKey: sourceId,
      metadata: { path: ["generation"], equals: generation },
    },
    select: { id: true, actorId: true, metadata: true },
    take: 2,
  });
  if (!row) return null;
  const parsed = firstCheck.safeParse(row.metadata);
  if (duplicate || !parsed.success || parsed.data.sourceId !== sourceId)
    throw new RecipeNotApplicableError("Inconsistent first check receipt");
  return { ...parsed.data, auditId: row.id, actorId: row.actorId };
}

/** Under the activation and source locks, never carry an unclaimed early slot into a replacement. */
export async function restoreFirstCheck(
  tx: Prisma.TransactionClient,
  sourceId: string,
  generation: number,
) {
  const receipt = await readFirstCheck(tx, sourceId, generation);
  if (
    !receipt ||
    (await tx.recipeAttemptPin.findFirst({ where: { sourceId, generation }, select: { id: true } }))
  )
    return;
  const { count } = await tx.festivalSource.updateMany({
    where: { id: sourceId, nextRunAt: new Date(receipt.scheduledAt) },
    data: { nextRunAt: new Date(receipt.originalNextRunAt) },
  });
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

export async function readEarlyObservationReceipt(
  tx: Pick<Prisma.TransactionClient, "operationalState">,
  requestId: string,
) {
  const row = await tx.operationalState.findUnique({
    where: { key: earlyObservationKey(requestId) },
  });
  if (!row) return null;
  const parsed = receiptSchema.parse(row.payload);
  if (parsed.requestId !== requestId)
    throw new Error("Early observation receipt does not match request");
  return parsed;
}

/** Complete only the lease owned by this durable request, together with its result. */
export async function completeEarlyObservation(
  tx: Prisma.TransactionClient,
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

  const { outcome, now } = completion;
  const status =
    outcome === "deferred"
      ? "deferred"
      : candidateId
        ? outcome === "success"
          ? "reviewPending"
          : "partialReview"
        : outcome === "success"
          ? "unchanged"
          : "failed";
  const retryAt =
    outcome === "deferred"
      ? completion.retryAt.toISOString()
      : outcome !== "success"
        ? (
            await tx.festivalSource.findUniqueOrThrow({
              where: { id: pin.sourceId },
              select: { nextRunAt: true },
            })
          ).nextRunAt?.toISOString()
        : undefined;
  await tx.operationalState.update({
    where: { key: earlyObservationKey(requestId) },
    data: {
      payload: {
        ...receipt,
        status,
        completedAt: now.toISOString(),
        ...(candidateId && { candidateId }),
        ...(reason && { reason }),
        ...(retryAt && { retryAt }),
      },
    },
  });
  if (outcome === "deferred" && retryAt) {
    await recordEarlyObservationPause(tx, pin.sourceId, retryAt);
  }
  return true;
}

export async function readEarlyObservationPause(
  tx: Prisma.TransactionClient,
  sourceId: string,
  now: Date,
) {
  const pause = await tx.operationalState.findUnique({
    where: { key: earlyObservationPauseKey(sourceId) },
  });
  if (!pause) return;
  const { retryAt } = z.object({ retryAt: captureTimestamp }).parse(pause.payload);
  if (retryAt > now.toISOString()) return retryAt;
}

/** All manual entry points must respect the same native retry deadline. */
export async function recordEarlyObservationPause(
  tx: Prisma.TransactionClient,
  sourceId: string,
  retryAt: string,
) {
  const key = earlyObservationPauseKey(sourceId);
  const payload = { retryAt };
  await tx.operationalState.upsert({
    where: { key },
    create: { key, payload },
    update: { payload },
  });
}
