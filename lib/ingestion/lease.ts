import { randomUUID } from "node:crypto";
import { param } from "@prisma/orm-postgres/runtime";
import type { Database, DatabaseReader } from "../database.ts";
import { isPrismaSerializationConflict } from "../prisma-errors.ts";
import { readActiveStoredRecipe } from "./recipes/active-recipe.ts";
import { RECIPE_WORKER_LABEL } from "./recipes/capture-store.ts";
import { programCatalogueVersion, type ProgramAuthority } from "./recipes/program-selection.ts";
import {
  readRecipeCatalogueContext,
  RecipeCatalogueContextError,
} from "./recipes/catalogue-context.ts";
import { RecipeNotApplicableError } from "./recipes/drafts.ts";
import { DEPRECATED_AFTER_MS, FAILURE_INTERVALS_SECONDS } from "./failure-policy.ts";

/** Audit action of a due source whose recipe could not be claimed. */
export const claimRefusedAction = "ingestion.recipe.claim-refused";

type SourceScope = { editionId: string; sourceId: string };
type ClaimOptions = { owner: string; now: Date; ttlMs: number };
type LeaseIdentity = { id: string; owner: string; updatedAt: Date };
export type SourceLeaseCompletion = {
  id: string;
  owner: string;
  now: Date;
  updatedAt: Date;
} & (
  | {
      outcome:
        "success" | "fetch_error" | "parser_error" | "pre_attempt_error" | "post_attempt_error";
    }
  | { outcome: "deferred"; retryAt: Date }
);
type Completion = SourceLeaseCompletion;

type RecipeSelectionPin = { sourceId: string; revision: number; generation: number };
export type AdminRecipeRefresh = { nextRunAt: Date | null };
export type RecipeAttemptPin = RecipeSelectionPin & {
  attemptId: string;
};
type ProgramAttemptPin = RecipeAttemptPin & {
  program: { programSha256: string; authority: ProgramAuthority };
};
function validateOwner(owner: string) {
  // Per-run random UUID, never a stable hostname or user-supplied source value.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner))
    throw new Error("Invalid ingestion lease owner");
}

function validateNow(now: Date) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
    throw new Error("Invalid ingestion lease time");
}

const timestamp = ({ raw }: DatabaseReader, time: Date | null) =>
  raw.sql`${param(time, { codecId: "pg/timestamp-date@1" })}::timestamp`.returns(
    "pg/timestamp-date@1",
  );

/** Deprecate at the deadline even while a weekly retry is not yet due.
 * Keep weekly probes enabled: a successful check restores the source.
 * Do not change the completed-review fence for a health-only transition. */
export async function markDeprecatedSources(
  database: DatabaseReader,
  now = new Date(),
): Promise<number> {
  validateNow(now);
  const clock = timestamp(database, now);
  const mark = database.raw.sql`
    UPDATE "FestivalSource" SET "deprecatedAt" = ${clock},
      "updatedAt" = CASE WHEN "reviewPinId" IS NULL THEN ${clock} ELSE "updatedAt" END
    WHERE enabled = true AND "deprecatedAt" IS NULL AND "consecutiveFailures" > 0
      AND "failureStartedAt" <= ${clock} - make_interval(secs => ${DEPRECATED_AFTER_MS / 1000}::int)
      AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${clock})
  `;
  return (await database.execute(mark.affectedCount().build())).affectedRows;
}

type ClaimedSource = {
  id: string;
  updatedAt: Date;
  editionId: string;
  nextRunAt: Date | null;
};

async function claimInSnapshot<T>(database: Database, claim: (tx: DatabaseReader) => Promise<T>) {
  try {
    return await database.transaction(claim, { isolationLevel: "RepeatableRead" });
  } catch (error) {
    // A concurrent claim or activation may have replaced a row after the snapshot.
    // Retry an aborted transaction once, with a new snapshot, not an uncertain write.
    if (!isPrismaSerializationConflict(error)) throw error;
    return database.transaction(claim, { isolationLevel: "RepeatableRead" });
  }
}

async function recordRecipeAttempt(
  tx: DatabaseReader,
  lease: LeaseIdentity,
  pin: ProgramAttemptPin,
  editionId: string,
) {
  const catalogueContext = await readRecipeCatalogueContext(
    tx,
    editionId,
    programCatalogueVersion(pin.program.authority),
  );
  await tx.orm.public.RecipeAttemptPin.create({
    id: pin.attemptId,
    sourceId: pin.sourceId,
    revision: pin.revision,
    generation: pin.generation,
    claimedAt: lease.updatedAt,
    catalogueContext,
  });
  return { lease, pin, catalogueContext };
}

function attemptPin(
  selection: NonNullable<Awaited<ReturnType<typeof readActiveStoredRecipe>>>,
): ProgramAttemptPin {
  const { sourceId, revision, generation } = selection;
  return {
    sourceId,
    revision,
    generation,
    attemptId: randomUUID(),
    program: { programSha256: selection.programSha256, authority: selection.programAuthority },
  };
}

/** Internal exact recipe claim, without jumping a source's normal cadence/backoff. */
export async function claimRecipeSourceLease(
  database: Database,
  { sourceId, editionId, owner, ttlMs }: SourceScope & Pick<ClaimOptions, "owner" | "ttlMs">,
) {
  return claimInSnapshot(database, async (tx) => {
    const selection = await readActiveStoredRecipe(tx, sourceId, "lease-claim");
    if (!selection || selection.editionId !== editionId) return null;
    const pin = attemptPin(selection);
    const options = { owner, ttlMs, now: new Date() };
    validateClaimOptions(options);
    const [lease] = await claimSources(tx, options, { ...pin, editionId });
    if (!lease) return null;
    const { id, updatedAt } = lease;
    return recordRecipeAttempt(tx, { id, updatedAt, owner }, pin, editionId);
  });
}

type ManualRecipeRequest = SourceScope &
  RecipeSelectionPin &
  Pick<ClaimOptions, "owner" | "now" | "ttlMs">;

/** A scoped refresh can take a due probe or a healthy early slot, never a pending review. */
export async function claimRefreshRecipeLease(tx: DatabaseReader, request: ManualRecipeRequest) {
  const claimed = await claimManualRecipeLease(tx, request, "refresh");
  if (!claimed) return null;
  const { nextRunAt, ...attempt } = claimed;
  return { ...attempt, adminRefresh: { nextRunAt } };
}

/** Admin admission and its request receipt must commit with this exact attempt. */
export async function claimEarlyRecipeLease(tx: DatabaseReader, request: ManualRecipeRequest) {
  const claimed = await claimManualRecipeLease(tx, request, "early");
  return claimed?.nextRunAt ? { ...claimed, nextRunAt: claimed.nextRunAt } : null;
}

async function claimManualRecipeLease(
  tx: DatabaseReader,
  request: ManualRecipeRequest,
  mode: "early" | "refresh",
) {
  const { sourceId, editionId, revision, generation, owner, now, ttlMs } = request;
  const selection = await readActiveStoredRecipe(tx, sourceId, "lease-claim");
  if (
    !selection ||
    selection.editionId !== editionId ||
    selection.revision !== revision ||
    selection.generation !== generation ||
    (mode === "early" &&
      !(
        "profile" in selection.programAuthority &&
        selection.programAuthority.evidenceAuthority.archiveOnly
      ))
  ) {
    if (mode === "refresh") return null;
    throw new RecipeNotApplicableError("An exact active archive-only recipe is required");
  }
  const pin = attemptPin(selection);
  const options = { owner, ttlMs, now };
  validateClaimOptions(options);
  const [claimed] = await claimSources(tx, options, { ...pin, editionId, manual: mode });
  if (!claimed) return null;
  const lease = { id: claimed.id, updatedAt: claimed.updatedAt, owner };
  return {
    ...(await recordRecipeAttempt(tx, lease, pin, editionId)),
    nextRunAt: claimed.nextRunAt,
  };
}

/**
 * One bounded, ordered due claim among sources with a selected recipe.
 * Selection, catalogue baseline and pin share one DB snapshot.
 */
export async function claimNextDueSource(database: Database, { owner, now, ttlMs }: ClaimOptions) {
  validateClaimOptions({ owner, now, ttlMs });
  const bounded = { owner, ttlMs, now: new Date(now.getTime()) };
  await markDeprecatedSources(database, bounded.now);
  return claimInSnapshot(database, async (tx) => {
    const [due] = await claimSources(tx, bounded);
    if (!due) return null;
    const { id, updatedAt, editionId } = due;
    const lease = { id, updatedAt, owner: bounded.owner };
    // Do not lock the selection row after taking the source lock (inverse order).
    // Activation writes the source row in its own transaction so a stale snapshot
    // cannot claim it, even when the selection was just inserted for the first time.
    const attempt = await (async () => {
      try {
        const selection = await readActiveStoredRecipe(tx, id, "preview");
        if (selection?.editionId !== editionId)
          throw new RecipeNotApplicableError("Recipe does not match claimed source");
        const pin = attemptPin(selection);
        return await recordRecipeAttempt(tx, lease, pin, editionId);
      } catch (error) {
        const reason =
          error instanceof RecipeNotApplicableError
            ? "selectionNotApplicable"
            : error instanceof RecipeCatalogueContextError
              ? "catalogueContextUnavailable"
              : null;
        if (!reason) throw error;
        // The claim, its pre-attempt backoff and its audit entry commit together. The source
        // is still locked and no recipe lease or attempt has been installed.
        const outcome = "pre_attempt_error";
        const recorded = await acknowledgeSourceLease(
          tx,
          { ...lease, now: bounded.now, outcome },
          tx.raw.sql`"leaseRecipeRevision" IS NULL`.returns("pg/bool@1"),
        );
        if (!recorded) throw error;
        // Both error classes have only fixed sentences, so this message quotes no address or page.
        const { message } = error as Error;
        await tx.orm.public.AdminAuditEntry.create({
          actorLabel: RECIPE_WORKER_LABEL,
          action: claimRefusedAction,
          resourceKey: id,
          createdAt: bounded.now,
          metadata: { outcome, reason, message },
        });
        return { kind: "recipeBlocked" as const, reason };
      }
    })();
    if ("kind" in attempt) return attempt;
    const { pin } = attempt;
    await tx.orm.public.FestivalSource.where({ id }).updateAll({
      updatedAt,
      leaseRecipeRevision: pin.revision,
      leaseRecipeGeneration: pin.generation,
      leaseRecipeAttemptId: pin.attemptId,
    });
    return { kind: "recipe" as const, ...attempt };
  });
}

function validateClaimOptions({ owner, now, ttlMs }: ClaimOptions) {
  validateOwner(owner);
  validateNow(now);
  if (!Number.isInteger(ttlMs) || ttlMs < 30_000 || ttlMs > 30 * 60_000)
    throw new Error("Invalid ingestion lease duration");
}

/** Lock the first source that is free and due, and give it to the owner. */
async function claimSources(
  tx: DatabaseReader,
  { owner, now, ttlMs }: ClaimOptions,
  pin?: RecipeAttemptPin & { editionId: string; manual?: "early" | "refresh" },
): Promise<ClaimedSource[]> {
  const { sql } = tx.raw;
  const { FestivalSource } = tx.orm.public;
  const clock = timestamp(tx, now);
  const scope = pin
    ? sql`id = ${pin.sourceId} AND "editionId" = ${pin.editionId}
        AND EXISTS (SELECT 1 FROM "FestivalEdition" edition
          WHERE edition.id = "FestivalSource"."editionId" AND edition."recordState" = 'CURRENT'
            AND edition.year = "FestivalSource"."editionYear"
            AND edition."festivalId" = "FestivalSource"."festivalId")`.returns("pg/bool@1")
    : sql`EXISTS (SELECT 1 FROM "ImporterRecipeActivation" activation
        WHERE activation."sourceId" = "FestivalSource".id AND activation.revision IS NOT NULL)`.returns(
        "pg/bool@1",
      );
  const due = sql`("nextRunAt" IS NULL OR "nextRunAt" <= ${clock})`.returns("pg/bool@1");
  const timing = pin?.manual
    ? sql`((${pin.manual === "refresh"} AND ${due}) OR ("nextRunAt" > ${clock}
          AND "lastSuccessAt" IS NOT NULL AND "lastAttemptAt" = "lastSuccessAt"
          AND "nextRunAt" <= "lastSuccessAt" + make_interval(secs => "cadenceSeconds")
          AND "consecutiveFailures" = 0 AND "lastError" IS NULL AND "failureStartedAt" IS NULL))
        AND "deprecatedAt" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "RecipeAttemptPin" prior
          JOIN "ImporterRecipeCaptureRun" capture ON capture."attemptPinId" = prior.id
          JOIN "IngestionAttempt" attempt ON attempt."recipeCaptureId" = capture.id
          JOIN "IngestionCandidate" candidate ON candidate."attemptId" = attempt.id
          WHERE prior."sourceId" = "FestivalSource".id
            AND prior.revision = ${pin.revision} AND prior.generation = ${pin.generation}
            AND (prior.id = "FestivalSource"."reviewPinId"
              OR prior.id = "FestivalSource"."leaseRecipeAttemptId"
              OR prior."claimedAt" = "FestivalSource"."updatedAt")
            AND capture."expiresAt" > ${clock}
            AND attempt.status = 'REVIEW' AND candidate."reviewState" = 'PENDING'
        )`.returns("pg/bool@1")
    : due;
  // An early request waits for a concurrent change of its source. Every other claim skips a locked source.
  if (pin?.manual === "early")
    await FestivalSource.where({ id: pin.sourceId }).select("id").forUpdate().first();
  const free = sql`
    SELECT id, "editionId", "nextRunAt" FROM "FestivalSource"
    WHERE enabled = true AND "configurationBackfilledAt" IS NOT NULL
      AND "festivalId" IS NOT NULL AND "editionId" IS NOT NULL
      AND "parserKey" IS NOT NULL AND "cadenceSeconds" > 0
      AND ${scope} AND ${timing}
      AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${clock})
    ORDER BY "nextRunAt" ASC NULLS FIRST, id ASC
    LIMIT 1 FOR UPDATE SKIP LOCKED
  `;
  const claimed = await tx.query(
    free
      .returnsRow({
        id: "pg/text@1",
        editionId: "pg/text@1",
        nextRunAt: { codecId: "pg/timestamp-date@1", nullable: true },
      })
      .build(),
  );
  for (const { id } of claimed)
    await FestivalSource.where({ id }).updateAll({
      leaseOwner: owner,
      leaseExpiresAt: new Date(now.getTime() + ttlMs),
      updatedAt: now,
      leaseRecipeRevision: pin?.revision ?? null,
      leaseRecipeGeneration: pin?.generation ?? null,
      leaseRecipeAttemptId: pin?.attemptId ?? null,
      reviewPinId: null,
    });
  return claimed.map((source) => ({ ...source, updatedAt: now }));
}

function matchesRecipeSource(id: string, pin: RecipeAttemptPin) {
  return (
    pin.sourceId === id &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(pin.attemptId) &&
    Number.isInteger(pin.revision) &&
    pin.revision > 0 &&
    pin.revision <= 2_147_483_647 &&
    Number.isInteger(pin.generation) &&
    pin.generation > 0 &&
    pin.generation <= 2_147_483_647
  );
}

/** Extend only expiry; a renewal must use the original pin and still-current selection. */
export async function renewSourceLease(
  database: Database,
  lease: LeaseIdentity,
  ttlMs: number,
  recipePin: RecipeAttemptPin,
): Promise<boolean> {
  const { id, owner, updatedAt } = lease;
  validateOwner(owner);
  validateNow(updatedAt);
  if (!id || !Number.isInteger(ttlMs) || ttlMs < 30_000 || ttlMs > 30 * 60_000)
    throw new Error("Invalid ingestion lease renewal");
  const { sourceId, revision, generation, attemptId } = recipePin;
  if (!matchesRecipeSource(id, { sourceId, revision, generation, attemptId })) return false;

  return database.transaction(async (tx) => {
    // Match the native claim lock order: selection before the source. Never extend a lease
    // based on an unlocked selection snapshot taken before a rollback.
    const active = await tx.orm.public.ImporterRecipeActivation.where({
      sourceId: id,
      revision,
      generation,
    })
      .select("sourceId")
      .forShare()
      .first();
    if (!active) return false;
    const extend = tx.raw.sql`
      WITH locked AS MATERIALIZED (
        SELECT id, "leaseExpiresAt" FROM "FestivalSource"
        WHERE id = ${id} AND "leaseOwner" = ${owner} AND "updatedAt" = ${timestamp(tx, updatedAt)}
          AND enabled = true AND "configurationBackfilledAt" IS NOT NULL
          AND "festivalId" IS NOT NULL AND "editionId" IS NOT NULL
          AND "parserKey" IS NOT NULL AND "cadenceSeconds" > 0
          AND "leaseRecipeAttemptId" = ${attemptId}
          AND "leaseRecipeRevision" = ${revision} AND "leaseRecipeGeneration" = ${generation}
        FOR NO KEY UPDATE
      )
      UPDATE "FestivalSource" source
      SET "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + (${ttlMs}::int * interval '1 millisecond')
      FROM locked WHERE source.id = locked.id
        AND locked."leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    `;
    const { affectedRows } = await tx.execute(extend.affectedCount().build());
    return affectedRows === 1;
  });
}

/** Recipe acknowledgements must use the exact selection pinned at attempt start. */
export async function completeRecipeSourceLease(
  database: DatabaseReader,
  completion: Completion,
  pin: RecipeAttemptPin,
  stagedCandidateId?: string,
  preservedNextRunAt?: Date | null,
): Promise<boolean> {
  if (!matchesRecipeSource(completion.id, pin)) return false;
  if (preservedNextRunAt) validateNow(preservedNextRunAt);
  const { sql } = database.raw;
  const slot =
    preservedNextRunAt === undefined
      ? sql`TRUE`.returns("pg/bool@1")
      : sql`"nextRunAt" IS NOT DISTINCT FROM
          ${timestamp(database, preservedNextRunAt)}`.returns("pg/bool@1");
  const staged =
    stagedCandidateId === undefined
      ? sql`TRUE`.returns("pg/bool@1")
      : sql`EXISTS (
          SELECT 1 FROM "IngestionCandidate" candidate
          JOIN "IngestionAttempt" attempt ON attempt.id = candidate."attemptId"
          JOIN "ImporterRecipeCaptureRun" capture ON capture.id = attempt."recipeCaptureId"
          WHERE candidate.id = ${stagedCandidateId} AND capture."attemptPinId" = ${pin.attemptId}
            AND attempt.status = 'REVIEW' AND candidate."reviewState" = 'PENDING'
            AND candidate."publishable" = false AND candidate."publishedAt" IS NULL
            AND candidate."reviewedAt" IS NULL AND candidate."reviewActor" IS NULL
            AND capture."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
          FOR SHARE OF candidate
        )`.returns("pg/bool@1");

  // Serialize with activation/rollback through the selection row. A snapshot read alone
  // would allow an acknowledgement to observe the old generation during an uncommitted switch.
  return acknowledgeSourceLease(
    database,
    completion,
    sql`"leaseRecipeAttemptId" = ${pin.attemptId}
      AND "leaseRecipeRevision" = ${pin.revision} AND "leaseRecipeGeneration" = ${pin.generation}
      AND ${slot}
      AND EXISTS (
        SELECT 1 FROM "ImporterRecipeActivation"
        WHERE "sourceId" = ${pin.sourceId} AND "revision" = ${pin.revision} AND "generation" = ${pin.generation}
        FOR SHARE
      )
      AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      AND ${staged}`.returns("pg/bool@1"),
    stagedCandidateId === undefined ? null : attemptReviewPin(pin, completion.outcome),
    preservedNextRunAt !== undefined,
  );
}

function attemptReviewPin(pin: RecipeAttemptPin, outcome: Completion["outcome"]) {
  if (outcome !== "success" && outcome !== "parser_error" && outcome !== "fetch_error")
    throw new Error("Invalid staged recipe completion outcome");
  return pin.attemptId;
}

type Condition = ReturnType<ReturnType<DatabaseReader["raw"]["sql"]>["returns"]>;

async function acknowledgeSourceLease(
  database: DatabaseReader,
  completion: Completion,
  selectionFence: Condition,
  reviewPinId: string | null = null,
  earlyObservation = false,
): Promise<boolean> {
  const { id, owner, now, updatedAt, outcome } = completion;
  validateOwner(owner);
  validateNow(now);
  validateNow(updatedAt);
  if (!id) throw new Error("Invalid ingestion completion");
  const { sql } = database.raw;
  const held = sql`id = ${id} AND "leaseOwner" = ${owner} AND enabled = true
    AND "configurationBackfilledAt" IS NOT NULL AND "updatedAt" = ${timestamp(database, updatedAt)}
    AND ${selectionFence}`.returns("pg/bool@1");
  const changesSource = async (update: ReturnType<typeof sql>) =>
    (await database.execute(update.affectedCount().build())).affectedRows === 1;
  if (outcome === "deferred") {
    validateNow(completion.retryAt);
    if (completion.retryAt <= now) throw new Error("Invalid ingestion deferral");
    const retryAt = timestamp(database, completion.retryAt);
    return changesSource(sql`
      UPDATE "FestivalSource"
      SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
          "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL,
          "nextRunAt" = CASE WHEN ${earlyObservation} THEN ${retryAt} ELSE greatest("nextRunAt", ${retryAt}) END
      WHERE ${held}
    `);
  }
  if (
    !["success", "fetch_error", "parser_error", "pre_attempt_error", "post_attempt_error"].includes(
      outcome,
    )
  )
    throw new Error("Invalid ingestion completion");
  const clock = timestamp(database, now);
  const reviewPin = param(reviewPinId, { codecId: "pg/text@1" });
  if (outcome === "success")
    return changesSource(sql`
      UPDATE "FestivalSource"
      SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
          "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL,
          "reviewPinId" = ${reviewPin}, "lastAttemptAt" = ${clock}, "lastSuccessAt" = ${clock},
          "lastError" = NULL, "failureStartedAt" = NULL, "deprecatedAt" = NULL, "consecutiveFailures" = 0,
          "nextRunAt" = CASE WHEN ${earlyObservation} THEN "nextRunAt"
            ELSE ${clock} + make_interval(secs => "cadenceSeconds") END,
          "updatedAt" = ${clock}
      WHERE ${held} AND "leaseExpiresAt" > ${clock}
    `);
  // A source without failures starts a new period of failures, whatever an earlier one left behind.
  const startedAt = sql`CASE WHEN "consecutiveFailures" = 0 THEN ${clock}
    ELSE COALESCE("failureStartedAt", ${clock}) END`.returns("pg/timestamp-date@1");
  return changesSource(sql`
    UPDATE "FestivalSource"
    SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
        "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL,
        "reviewPinId" = ${reviewPin}, "lastAttemptAt" = ${clock}, "lastError" = ${outcome},
        "failureStartedAt" = ${startedAt},
        "deprecatedAt" = CASE
          WHEN (${startedAt}) <= ${clock} - make_interval(secs => ${DEPRECATED_AFTER_MS / 1000}::int)
          THEN COALESCE("deprecatedAt", ${clock}) ELSE "deprecatedAt" END,
        "consecutiveFailures" = "consecutiveFailures" + 1,
        "nextRunAt" = ${clock} + make_interval(
          secs => (string_to_array(${FAILURE_INTERVALS_SECONDS.join(",")}, ',')::int[])[
            least("consecutiveFailures" + 1, ${FAILURE_INTERVALS_SECONDS.length}::int)
          ]),
        "updatedAt" = ${clock}
    WHERE ${held} AND "leaseExpiresAt" > ${clock}
  `);
}

/** Cleanup after fenced completion fails: remove only this worker's lease.
 * Never advance the schedule, overwrite an operator edit, or clear a reclaimed owner. */
export async function releaseOwnedSourceLease(
  database: Database,
  lease: Pick<LeaseIdentity, "id" | "owner">,
): Promise<boolean> {
  validateOwner(lease.owner);
  if (!lease.id) throw new Error("Invalid ingestion lease release");
  // Not with the ORM: it would also move "updatedAt", the time that events and claims compare.
  const release = database.raw.sql`
    UPDATE "FestivalSource" SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
        "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL
    WHERE id = ${lease.id} AND "leaseOwner" = ${lease.owner}
  `;
  return (await database.execute(release.affectedCount().build())).affectedRows === 1;
}
