import { PROGRAM_LEASE_MS } from "../program-budgets.ts";
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { fingerprint } from "../agent-contract.ts";
import { claimEarlyRecipeLease } from "../lease.ts";
import { isPrismaSerializationConflict } from "../../prisma-errors.ts";
import { RecipeSelectionConflictError } from "./activation.ts";
import { readActiveStoredRecipe } from "./active-recipe.ts";
import { executeDueRecipe } from "./due-worker.ts";
import {
  earlyObservationKey,
  firstCheckAction,
  readFirstCheck,
  readEarlyObservationPause,
  readEarlyObservationReceipt,
  type EarlyObservationReceipt,
} from "./early-observation-receipt.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";
import { within } from "../../transaction-bridge.ts";
import { databaseOf } from "../../database.ts";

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

export const scheduleFirstCheckInput = earlyObservationInput.omit({ requestId: true }).extend({
  operation: z.literal("scheduleFirstCheck"),
});
export const recheckSourceInput = earlyObservationInput
  .pick({ sourceId: true, reason: true })
  .extend({
    operation: z.literal("recheckSource"),
  });

const recheckAction = "ingestion.recipe.recheck-scheduled";
const recheckPauseMinutes = 10;

/** A healthy source that nobody claims and that waits for its next regular check. */
const lockWaitingSource = (
  tx: Prisma.TransactionClient,
  {
    sourceId,
    editionId,
    now,
    also,
  }: Record<"sourceId" | "editionId", string> & {
    now: Date;
    also: Prisma.Sql;
  },
) => tx.$queryRaw<{ nextRunAt: Date; lastAttemptAt: Date }[]>`
  SELECT "nextRunAt", "lastAttemptAt" FROM "FestivalSource" s
  WHERE s.id = ${sourceId} AND "editionId" = ${editionId}
    AND EXISTS (SELECT 1 FROM "FestivalEdition" e WHERE e.id = s."editionId" AND e."recordState" = 'CURRENT'
      AND e.year = s."editionYear" AND e."festivalId" = s."festivalId" FOR SHARE)
    AND enabled AND "configurationBackfilledAt" IS NOT NULL AND "parserKey" IS NOT NULL
    AND "deprecatedAt" IS NULL AND "cadenceSeconds" > 0 AND "nextRunAt" > ${now}
    AND "leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL
    AND "leaseRecipeAttemptId" IS NULL AND "leaseRecipeRevision" IS NULL AND "leaseRecipeGeneration" IS NULL
    AND ${also}
  FOR UPDATE
`;
const healthy = (now: Date) => Prisma.sql`("lastSuccessAt" IS NOT DISTINCT FROM "lastAttemptAt"
  AND "nextRunAt" <= coalesce("lastSuccessAt", ${now}) + make_interval(secs => "cadenceSeconds")
  AND "lastError" IS NULL AND "failureStartedAt" IS NULL)`;

function reconcileReservation<T>(reserve: () => Promise<T>) {
  return reserve().catch((error: unknown) => {
    // The competing claim or receipt may have committed after our snapshot.
    // Reconcile from a fresh snapshot once, before any network observation.
    if (
      isPrismaSerializationConflict(error) ||
      (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
    )
      return reserve();
    throw error;
  });
}

/**
 * Advance the slot of a selection that no worker has claimed yet. Only the normal due worker can run it.
 * A recorded failure then belongs to the replaced recipe and does not delay the new one.
 * A source without a recorded attempt never ran, unless an old claim was deferred to a retry deadline.
 */
export async function scheduleFirstCheck(
  db: PrismaClient,
  value: z.input<typeof scheduleFirstCheckInput>,
  actorId: string,
) {
  const { sourceId, editionId, revision, generation, reason } =
    scheduleFirstCheckInput.parse(value);
  const conflict = new RecipeSelectionConflictError("Recipe is not eligible for a first check");
  const reserve = () =>
    db.$transaction(
      async (tx) => {
        await lockRecipeReviewAdministrator(await within(tx), actorId);
        const active = await readActiveStoredRecipe(await within(tx), sourceId, "lease-claim");
        if (
          active?.generation !== generation ||
          active.revision !== revision ||
          active.editionId !== editionId
        )
          throw conflict;
        const previous = await readFirstCheck(await within(tx), sourceId, generation);
        if (previous) {
          const { actorId: actor, reason: priorReason, ...receipt } = previous;
          if (
            actor !== actorId ||
            priorReason !== reason ||
            receipt.revision !== revision ||
            receipt.editionId !== editionId
          )
            throw conflict;
          return receipt;
        }

        const [{ now }] = await tx.$queryRaw<[{ now: Date }]>`
        SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now
      `;
        if (await readEarlyObservationPause(await within(tx), sourceId, now)) throw conflict;
        const [source] = await lockWaitingSource(tx, {
          sourceId,
          editionId,
          now,
          also: Prisma.sql`("consecutiveFailures" > 0 OR ${healthy(now)})
            AND NOT EXISTS (SELECT 1 FROM "RecipeAttemptPin" WHERE "sourceId" = s.id
              AND (generation = ${generation} OR s."lastAttemptAt" IS NULL))`,
        });
        if (!source) throw conflict;
        const receipt = {
          sourceId,
          editionId,
          revision,
          generation,
          originalNextRunAt: source.nextRunAt.toISOString(),
          scheduledAt: now.toISOString(),
        };
        await tx.festivalSource.update({ where: { id: sourceId }, data: { nextRunAt: now } });
        const audit = await tx.adminAuditEntry.create({
          data: {
            actorId,
            actorLabel: "administrator",
            action: firstCheckAction,
            resourceKey: sourceId,
            metadata: { ...receipt, reason },
          },
        });
        return { ...receipt, auditId: audit.id };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  return reconcileReservation(reserve);
}

/**
 * Another check of the selected revision after a catalogue change, for example a new artist alias.
 * A failed source keeps its retry time, because the site may have asked for it.
 */
export async function recheckRecipeSource(
  db: PrismaClient,
  value: z.input<typeof recheckSourceInput>,
  actorId: string,
) {
  const { sourceId, reason } = recheckSourceInput.parse(value);
  const conflict = new RecipeSelectionConflictError("Source is not eligible for another check");
  const reserve = () =>
    db.$transaction(
      async (tx) => {
        await lockRecipeReviewAdministrator(await within(tx), actorId);
        const active = await readActiveStoredRecipe(await within(tx), sourceId, "lease-claim");
        if (!active) throw conflict;
        const { editionId, revision, generation } = active;
        const [{ now }] = await tx.$queryRaw<[{ now: Date }]>`
          SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now
        `;
        if (await readEarlyObservationPause(await within(tx), sourceId, now)) throw conflict;
        const [source] = await lockWaitingSource(tx, {
          sourceId,
          editionId,
          now,
          also: Prisma.sql`"consecutiveFailures" = 0 AND ${healthy(now)}
            AND "lastAttemptAt" IS NOT NULL`,
        });
        if (!source) throw conflict;
        // The request often follows the review of the last check. The site gets its pause all the same.
        const pauseEnd = source.lastAttemptAt.getTime() + recheckPauseMinutes * 60_000;
        const nextRunAt = new Date(
          Math.min(source.nextRunAt.getTime(), Math.max(now.getTime(), pauseEnd)),
        );
        const receipt = {
          sourceId,
          editionId,
          revision,
          generation,
          originalNextRunAt: source.nextRunAt.toISOString(),
          scheduledAt: nextRunAt.toISOString(),
        };
        await tx.festivalSource.update({ where: { id: sourceId }, data: { nextRunAt } });
        const audit = await tx.adminAuditEntry.create({
          data: {
            actorId,
            actorLabel: "administrator",
            action: recheckAction,
            resourceKey: sourceId,
            metadata: { ...receipt, reason },
          },
        });
        return { ...receipt, auditId: audit.id };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  return reconcileReservation(reserve);
}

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
        await lockRecipeReviewAdministrator(await within(tx), actorId);
        const previous = await readEarlyObservationReceipt(await within(tx), requestId);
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
        const retryAt = await readEarlyObservationPause(await within(tx), sourceId, now);
        if (retryAt)
          return {
            kind: "receipt" as const,
            receipt: { status: "blocked" as const, reason: "deferred", retryAt },
          };
        const claim = await claimEarlyRecipeLease(await within(tx), {
          sourceId,
          editionId,
          revision,
          generation,
          owner: randomUUID(),
          now,
          ttlMs: PROGRAM_LEASE_MS,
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
  const reservation = await reconcileReservation(reserve);
  if (reservation.kind === "receipt") return reservation.receipt;
  await executeDueRecipe(
    databaseOf(db),
    { ...reservation.claim, earlyRequestId: requestId },
    { trigger: "MANUAL", sourceCommit: process.env.DEPLOYED_COMMIT ?? "local" },
    requestForBinding,
  );
  const receipt = await readEarlyObservationReceipt(databaseOf(db), requestId);
  if (!receipt || receipt.status === "running")
    throw new Error("Early observation result was not recorded");
  return publicReceipt(receipt);
}
