import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { fingerprint } from "../agent-contract.ts";
import { claimEarlyOrganizerLease } from "../lease.ts";
import { isPrismaSerializationConflict } from "../../prisma-errors.ts";
import { RecipeSelectionConflictError } from "./activation.ts";
import { captureTimestamp } from "./capture.ts";
import { executeDueRecipe } from "./due-worker.ts";
import {
  earlyObservationKey,
  earlyObservationPauseKey,
  readEarlyObservationReceipt,
  type EarlyObservationReceipt,
} from "./early-observation-receipt.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const ordinal = z.int().min(1).max(2147483647);
export const earlyObservationInput = z.strictObject({
  operation: z.literal("observeEarly"),
  requestId: z.uuidv4(),
  sourceId: id,
  editionId: id,
  revision: ordinal,
  generation: ordinal,
  reason: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((value) => !/\p{Cc}/u.test(value)),
});

function publicReceipt({ intentSha256: _digest, ...receipt }: EarlyObservationReceipt) {
  return receipt;
}

/** Repeated requests reconcile the original lease and receipt without collecting twice. */
export async function observeRecipeEarly(
  db: PrismaClient,
  value: z.input<typeof earlyObservationInput>,
  actorId: string,
  requestForBinding?: Parameters<typeof executeDueRecipe>[3],
) {
  const command = earlyObservationInput.parse(value);
  const { requestId, sourceId, editionId, revision, generation, reason } = command;
  const intentSha256 = fingerprint({ command, actorId });
  const reserve = () =>
    db.$transaction(
      async (tx) => {
        await lockRecipeReviewAdministrator(tx, actorId);
        const previous = await readEarlyObservationReceipt(tx, requestId);
        const [clock] = await tx.$queryRaw<
          [{ now: Date }]
        >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
        const { now } = clock;
        if (previous) {
          if (previous.intentSha256 !== intentSha256)
            throw new RecipeSelectionConflictError("Early observation request was already used");
          const live =
            previous.status !== "running" ||
            (await tx.festivalSource.findFirst({
              where: {
                id: sourceId,
                editionId,
                edition: { recordState: "CURRENT" },
                enabled: true,
                configurationBackfilledAt: { not: null },
                updatedAt: new Date(previous.claimedAt),
                nextRunAt: new Date(previous.originalNextRunAt),
                leaseOwner: { not: null },
                leaseExpiresAt: { gt: now },
                leaseRecipeAttemptId: previous.attemptId,
                leaseRecipeRevision: revision,
                leaseRecipeGeneration: generation,
                recipeActivation: { is: { revision, generation } },
              },
              select: { id: true },
            }));
          return {
            kind: "receipt" as const,
            receipt: live
              ? publicReceipt(previous)
              : {
                  ...publicReceipt(previous),
                  status: "interrupted" as const,
                },
          };
        }
        const pause = await tx.operationalState.findUnique({
          where: { key: earlyObservationPauseKey(sourceId) },
        });
        if (pause) {
          const { retryAt } = z.object({ retryAt: captureTimestamp }).parse(pause.payload);
          if (retryAt > now.toISOString())
            return {
              kind: "receipt" as const,
              receipt: { status: "blocked" as const, reason: "deferred", retryAt },
            };
        }
        const claim = await claimEarlyOrganizerLease(tx, {
          sourceId,
          editionId,
          revision,
          generation,
          owner: randomUUID(),
          now,
          ttlMs: 120_000,
        });
        if (!claim)
          return {
            kind: "receipt" as const,
            receipt: { status: "blocked" as const, reason: "sourceNotReady" },
          };
        const receipt: EarlyObservationReceipt = {
          requestId,
          intentSha256,
          sourceId,
          editionId,
          revision,
          generation,
          attemptId: claim.pin.attemptId,
          claimedAt: claim.lease.updatedAt.toISOString(),
          originalNextRunAt: claim.nextRunAt.toISOString(),
          status: "running",
        };
        await tx.operationalState.create({
          data: { key: earlyObservationKey(requestId), payload: receipt },
        });
        await tx.adminAuditEntry.create({
          data: {
            action: "ingestion.recipe.observe-early",
            actorId,
            actorLabel: "administrator",
            target: sourceId,
            metadata: { ...receipt, reason },
          },
        });
        return { kind: "claimed" as const, claim };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  const reservation = await reserve().catch((error: unknown) => {
    // The competing claim or receipt may have committed after our snapshot.
    // Reconcile from a fresh snapshot once, before any network observation.
    if (
      isPrismaSerializationConflict(error) ||
      (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
    )
      return reserve();
    throw error;
  });
  if (reservation.kind === "receipt") return reservation.receipt;
  await executeDueRecipe(
    db,
    { ...reservation.claim, earlyRequestId: requestId },
    { trigger: "MANUAL", sourceCommit: process.env.DEPLOYED_COMMIT ?? "local" },
    requestForBinding,
  );
  const receipt = await readEarlyObservationReceipt(db, requestId);
  if (!receipt || receipt.status === "running")
    throw new Error("Early observation result was not recorded");
  return publicReceipt(receipt);
}
