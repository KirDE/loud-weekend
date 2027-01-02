import { PROGRAM_LEASE_MS } from "../program-budgets.ts";
import { randomUUID } from "node:crypto";
import { databaseTime, timestamp, type Database, type DatabaseReader } from "../../database.ts";
import { z } from "zod";
import { fingerprint } from "../agent-contract.ts";
import { claimEarlyRecipeLease } from "../lease.ts";
import { isDuplicate } from "../../database-errors.ts";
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
const lockWaitingSource = async (
  tx: DatabaseReader,
  { sourceId, editionId }: Record<"sourceId" | "editionId", string>,
  now: ReturnType<typeof timestamp>,
  also: ConditionSql,
) => {
  const waiting = tx.raw.sql`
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
  const [source] = await tx.query(
    waiting
      .returnsRow({
        nextRunAt: "pg/timestamp-date@1",
        lastAttemptAt: { codecId: "pg/timestamp-date@1", nullable: true },
      })
      .build(),
  );
  return source;
};
const healthy = ({ raw }: DatabaseReader, now: ReturnType<typeof timestamp>) =>
  raw.sql`("lastSuccessAt" IS NOT DISTINCT FROM "lastAttemptAt"
  AND "nextRunAt" <= coalesce("lastSuccessAt", ${now}) + make_interval(secs => "cadenceSeconds")
  AND "lastError" IS NULL AND "failureStartedAt" IS NULL)`.returns("pg/bool@1");
type ConditionSql = ReturnType<typeof healthy>;

function reconcileReservation<T>(reserve: () => Promise<T>) {
  return reserve().catch((error: unknown) => {
    // The competing claim or receipt may have committed after our snapshot.
    // Reconcile from a fresh snapshot once, before any network observation.
    if (isPrismaSerializationConflict(error) || isDuplicate(error)) return reserve();
    throw error;
  });
}

/**
 * Advance the slot of a selection that no worker has claimed yet. Only the normal due worker can run it.
 * A recorded failure then belongs to the replaced recipe and does not delay the new one.
 * A source without a recorded attempt never ran, unless an old claim was deferred to a retry deadline.
 */
export async function scheduleFirstCheck(
  database: Database,
  value: z.input<typeof scheduleFirstCheckInput>,
  actorId: string,
) {
  const { sourceId, editionId, revision, generation, reason } =
    scheduleFirstCheckInput.parse(value);
  const conflict = new RecipeSelectionConflictError("Recipe is not eligible for a first check");
  const reserve = () =>
    database.transaction(
      async (tx) => {
        await lockRecipeReviewAdministrator(tx, actorId);
        const active = await readActiveStoredRecipe(tx, sourceId, "lease-claim");
        if (
          active?.generation !== generation ||
          active.revision !== revision ||
          active.editionId !== editionId
        )
          throw conflict;
        const previous = await readFirstCheck(tx, sourceId, generation);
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

        const now = await databaseTime(tx);
        if (await readEarlyObservationPause(tx, sourceId, now)) throw conflict;
        const time = timestamp(tx, now);
        const unclaimed = tx.raw.sql`("consecutiveFailures" > 0 OR ${healthy(tx, time)})
          AND NOT EXISTS (SELECT 1 FROM "RecipeAttemptPin" WHERE "sourceId" = s.id
            AND (generation = ${generation} OR s."lastAttemptAt" IS NULL))`.returns("pg/bool@1");
        const source = await lockWaitingSource(tx, { sourceId, editionId }, time, unclaimed);
        if (!source) throw conflict;
        const receipt = {
          sourceId,
          editionId,
          revision,
          generation,
          originalNextRunAt: source.nextRunAt.toISOString(),
          scheduledAt: now.toISOString(),
        };
        await tx.orm.public.FestivalSource.where({ id: sourceId }).updateFirst({ nextRunAt: now });
        const audit = await tx.orm.public.AdminAuditEntry.create({
          actorId,
          actorLabel: "administrator",
          action: firstCheckAction,
          resourceKey: sourceId,
          metadata: { ...receipt, reason },
        });
        return { ...receipt, auditId: audit.id };
      },
      { isolationLevel: "Serializable" },
    );
  return reconcileReservation(reserve);
}

/**
 * Another check of the selected revision after a catalogue change, for example a new artist alias.
 * A failed source keeps its retry time, because the site may have asked for it.
 */
export async function recheckRecipeSource(
  database: Database,
  value: z.input<typeof recheckSourceInput>,
  actorId: string,
) {
  const { sourceId, reason } = recheckSourceInput.parse(value);
  const conflict = new RecipeSelectionConflictError("Source is not eligible for another check");
  const reserve = () =>
    database.transaction(
      async (tx) => {
        await lockRecipeReviewAdministrator(tx, actorId);
        const active = await readActiveStoredRecipe(tx, sourceId, "lease-claim");
        if (!active) throw conflict;
        const { editionId, revision, generation } = active;
        const now = await databaseTime(tx);
        if (await readEarlyObservationPause(tx, sourceId, now)) throw conflict;
        const time = timestamp(tx, now);
        const checked = tx.raw.sql`"consecutiveFailures" = 0 AND ${healthy(tx, time)}
          AND "lastAttemptAt" IS NOT NULL`.returns("pg/bool@1");
        const source = await lockWaitingSource(tx, { sourceId, editionId }, time, checked);
        if (!source?.lastAttemptAt) throw conflict;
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
        await tx.orm.public.FestivalSource.where({ id: sourceId }).updateFirst({ nextRunAt });
        const audit = await tx.orm.public.AdminAuditEntry.create({
          actorId,
          actorLabel: "administrator",
          action: recheckAction,
          resourceKey: sourceId,
          metadata: { ...receipt, reason },
        });
        return { ...receipt, auditId: audit.id };
      },
      { isolationLevel: "Serializable" },
    );
  return reconcileReservation(reserve);
}

function publicReceipt({ intentSha256: _digest, ...receipt }: EarlyObservationReceipt) {
  return receipt;
}

/** Repeated requests reconcile the original lease and receipt without collecting twice. */
export async function observeRecipeEarly(
  database: Database,
  value: z.input<typeof earlyObservationInput>,
  actorId: string,
  requestForBinding?: Parameters<typeof executeDueRecipe>[3],
) {
  const command = earlyObservationInput.parse(value);
  const { requestId, sourceId, editionId, revision, generation, reason } = command;
  const intentSha256 = fingerprint({ command, actorId });
  const reserve = () =>
    database.transaction(
      async (tx) => {
        await lockRecipeReviewAdministrator(tx, actorId);
        const { AdminAuditEntry, FestivalSource, OperationalState } = tx.orm.public;
        const previous = await readEarlyObservationReceipt(tx, requestId);
        const now = await databaseTime(tx);
        if (previous) {
          if (previous.intentSha256 !== intentSha256)
            throw new RecipeSelectionConflictError("Early observation request was already used");
          const live =
            previous.status !== "running" ||
            (await FestivalSource.where({
              id: sourceId,
              editionId,
              enabled: true,
              updatedAt: new Date(previous.claimedAt),
              nextRunAt: new Date(previous.originalNextRunAt),
              leaseRecipeAttemptId: previous.attemptId,
              leaseRecipeRevision: revision,
              leaseRecipeGeneration: generation,
            })
              .where((source) => source.configurationBackfilledAt.isNotNull())
              .where((source) => source.leaseOwner.isNotNull())
              .where((source) => source.leaseExpiresAt.gt(now))
              .where((source) => source.edition.some({ recordState: "CURRENT" }))
              .where((source) => source.recipeActivation.some({ revision, generation }))
              .select("id")
              .first());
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
        const retryAt = await readEarlyObservationPause(tx, sourceId, now);
        if (retryAt)
          return {
            kind: "receipt" as const,
            receipt: { status: "blocked" as const, reason: "deferred", retryAt },
          };
        const claim = await claimEarlyRecipeLease(tx, {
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
        await OperationalState.create({ key: earlyObservationKey(requestId), payload: receipt });
        await AdminAuditEntry.create({
          action: "ingestion.recipe.observe-early",
          actorId,
          actorLabel: "administrator",
          target: sourceId,
          metadata: { ...receipt, reason },
        });
        return { kind: "claimed" as const, claim };
      },
      { isolationLevel: "Serializable" },
    );
  const reservation = await reconcileReservation(reserve);
  if (reservation.kind === "receipt") return reservation.receipt;
  await executeDueRecipe(
    database,
    { ...reservation.claim, earlyRequestId: requestId },
    { trigger: "MANUAL", sourceCommit: process.env.DEPLOYED_COMMIT ?? "local" },
    requestForBinding,
  );
  const receipt = await readEarlyObservationReceipt(database, requestId);
  if (!receipt || receipt.status === "running")
    throw new Error("Early observation result was not recorded");
  return publicReceipt(receipt);
}
