import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { isPrismaSerializationConflict } from "../prisma-errors.ts";
import { readActiveStoredRecipe } from "./recipes/active-recipe.ts";
import { RECIPE_WORKER_LABEL } from "./recipes/capture-store.ts";
import { programCatalogueVersion, type ProgramAuthority } from "./recipes/program-selection.ts";
import {
  readRecipeCatalogueContext,
  RecipeCatalogueContextError,
} from "./recipes/catalogue-context.ts";
import type { z } from "zod";
import type { ImporterRecipe, recipeProgram } from "./recipes/schema.ts";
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
  program?: { programSha256: string; authority: ProgramAuthority };
};
type LeaseWriteClient = Pick<PrismaClient, "$queryRaw">;

function validateOwner(owner: string) {
  // Per-run random UUID, never a stable hostname or user-supplied source value.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner))
    throw new Error("Invalid ingestion lease owner");
}

function validateNow(now: Date) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
    throw new Error("Invalid ingestion lease time");
}

/** Deprecate at the deadline even while a weekly retry is not yet due.
 * Keep weekly probes enabled: a successful check restores the source.
 * Do not change the completed-review fence for a health-only transition. */
export async function markDeprecatedSources(
  db: Pick<PrismaClient, "$executeRaw">,
  now = new Date(),
): Promise<number> {
  validateNow(now);
  return db.$executeRaw`
UPDATE "FestivalSource" SET "deprecatedAt" = (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC'),
    "updatedAt" = CASE WHEN "reviewPinId" IS NULL
      THEN (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')
      ELSE "updatedAt" END
    WHERE enabled = true AND "deprecatedAt" IS NULL
    AND "consecutiveFailures" > 0 AND "failureStartedAt" <= (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC') - make_interval(secs => ${DEPRECATED_AFTER_MS / 1000})
    AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC'))
`;
}

type ClaimedSource = {
  id: string;
  updatedAt: Date;
  editionId: string;
  nextRunAt: Date | null;
};

async function claimInSnapshot<T>(
  db: PrismaClient,
  claim: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  try {
    return await db.$transaction(claim, {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  } catch (error) {
    // A concurrent claim or activation may have replaced a row after the snapshot.
    // Retry an aborted transaction once, with a new snapshot, not an uncertain write.
    if (!isPrismaSerializationConflict(error)) throw error;
    return db.$transaction(claim, {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  }
}

async function recordRecipeAttempt(
  tx: Prisma.TransactionClient,
  lease: LeaseIdentity,
  pin: RecipeAttemptPin,
  editionId: string,
  recipe: ImporterRecipe | z.infer<typeof recipeProgram>,
) {
  const hasTicketEvidence =
    recipe.version === 1 &&
    recipe.steps.some(({ fields }) => fields.ordinaryAdmission !== undefined);
  const catalogueContext = await readRecipeCatalogueContext(
    tx,
    editionId,
    pin.program ? programCatalogueVersion(pin.program.authority) : hasTicketEvidence ? 4 : 3,
  );
  await tx.recipeAttemptPin.create({
    data: {
      id: pin.attemptId,
      sourceId: pin.sourceId,
      revision: pin.revision,
      generation: pin.generation,
      claimedAt: lease.updatedAt,
      catalogueContext,
    },
  });
  return { lease, pin, catalogueContext };
}

function attemptPin(
  selection: NonNullable<Awaited<ReturnType<typeof readActiveStoredRecipe>>>,
): RecipeAttemptPin {
  const { sourceId, revision, generation } = selection;
  return {
    sourceId,
    revision,
    generation,
    attemptId: randomUUID(),
    ...(selection.kind === "program" && {
      program: { programSha256: selection.programSha256, authority: selection.programAuthority },
    }),
  };
}

/** Internal exact recipe claim, without jumping a source's normal cadence/backoff. */
export async function claimRecipeSourceLease(
  db: PrismaClient,
  { sourceId, editionId, owner, ttlMs }: SourceScope & Pick<ClaimOptions, "owner" | "ttlMs">,
) {
  return claimInSnapshot(db, async (tx) => {
    const selection = await readActiveStoredRecipe(tx, sourceId, "lease-claim");
    if (!selection || selection.editionId !== editionId) return null;
    const pin =
      selection.kind === "program"
        ? attemptPin(selection)
        : { ...selection, attemptId: randomUUID() };
    const options = { owner, ttlMs, now: new Date() };
    validateClaimOptions(options);
    const [lease] = await claimSources(tx, options, { ...pin, editionId });
    if (!lease) return null;
    const { id, updatedAt } = lease;
    return recordRecipeAttempt(tx, { id, updatedAt, owner }, pin, editionId, selection.recipe);
  });
}

type ManualRecipeRequest = SourceScope &
  RecipeSelectionPin &
  Pick<ClaimOptions, "owner" | "now" | "ttlMs">;

/** A scoped refresh can take a due probe or a healthy early slot, never a pending review. */
export async function claimRefreshRecipeLease(
  tx: Prisma.TransactionClient,
  request: ManualRecipeRequest,
) {
  const claimed = await claimManualRecipeLease(tx, request, "refresh");
  if (!claimed) return null;
  const { nextRunAt, ...attempt } = claimed;
  return { ...attempt, adminRefresh: { nextRunAt } };
}

/** Admin admission and its request receipt must commit with this exact attempt. */
export async function claimEarlyRecipeLease(
  tx: Prisma.TransactionClient,
  request: ManualRecipeRequest & { programTtlMs: number },
) {
  const claimed = await claimManualRecipeLease(tx, request, "early", request.programTtlMs);
  return claimed?.nextRunAt ? { ...claimed, nextRunAt: claimed.nextRunAt } : null;
}

async function claimManualRecipeLease(
  tx: Prisma.TransactionClient,
  request: ManualRecipeRequest,
  mode: "early" | "refresh",
  programTtlMs = request.ttlMs,
) {
  const { sourceId, editionId, revision, generation, owner, now, ttlMs } = request;
  const selection = await readActiveStoredRecipe(tx, sourceId, "lease-claim");
  if (
    !selection ||
    selection.editionId !== editionId ||
    selection.revision !== revision ||
    selection.generation !== generation ||
    (mode === "early" &&
      (selection.kind === "program"
        ? !(
            "profile" in selection.programAuthority &&
            selection.programAuthority.evidenceAuthority.archiveOnly
          )
        : !selection.recipe.steps[0].organizerInterval))
  ) {
    if (mode === "refresh") return null;
    throw new RecipeNotApplicableError(
      "An exact active organizer or archive-only recipe is required",
    );
  }
  const pin = attemptPin(selection);
  const options = {
    owner,
    ttlMs: selection.kind === "program" ? programTtlMs : ttlMs,
    now,
  };
  validateClaimOptions(options);
  const [claimed] = await claimSources(tx, options, { ...pin, editionId, manual: mode });
  if (!claimed) return null;
  const lease = { id: claimed.id, updatedAt: claimed.updatedAt, owner };
  return {
    ...(await recordRecipeAttempt(tx, lease, pin, editionId, selection.recipe)),
    nextRunAt: claimed.nextRunAt,
  };
}

/**
 * One bounded, ordered due claim among sources with a selected recipe.
 * Selection, catalogue baseline and pin share one DB snapshot.
 */
export async function claimNextDueSource(db: PrismaClient, { owner, now, ttlMs }: ClaimOptions) {
  validateClaimOptions({ owner, now, ttlMs });
  const bounded = { owner, ttlMs, now: new Date(now.getTime()) };
  await markDeprecatedSources(db, bounded.now);
  return claimInSnapshot(db, async (tx) => {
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
        return await recordRecipeAttempt(tx, lease, pin, editionId, selection.recipe);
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
          Prisma.sql`AND "leaseRecipeRevision" IS NULL`,
        );
        if (!recorded) throw error;
        // Both error classes have only fixed sentences, so this message quotes no address or page.
        const { message } = error as Error;
        await tx.adminAuditEntry.create({
          data: {
            actorLabel: RECIPE_WORKER_LABEL,
            action: claimRefusedAction,
            resourceKey: id,
            createdAt: bounded.now,
            metadata: { outcome, reason, message },
          },
        });
        return { kind: "recipeBlocked" as const, reason };
      }
    })();
    if ("kind" in attempt) return attempt;
    const { pin } = attempt;
    await tx.festivalSource.update({
      where: { id },
      data: {
        updatedAt,
        leaseRecipeRevision: pin.revision,
        leaseRecipeGeneration: pin.generation,
        leaseRecipeAttemptId: pin.attemptId,
      },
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

async function claimSources(
  db: LeaseWriteClient,
  { owner, now, ttlMs }: ClaimOptions,
  pin?: RecipeAttemptPin & { editionId: string; manual?: "early" | "refresh" },
): Promise<ClaimedSource[]> {
  const scope = pin
    ? Prisma.sql`
    AND id = ${pin.sourceId} AND "editionId" = ${pin.editionId}
    AND EXISTS (SELECT 1 FROM "FestivalEdition" edition
      WHERE edition.id = "FestivalSource"."editionId" AND edition."recordState" = 'CURRENT'
        AND edition.year = "FestivalSource"."editionYear" AND edition."festivalId" = "FestivalSource"."festivalId")
  `
    : Prisma.sql`
    AND EXISTS (SELECT 1 FROM "ImporterRecipeActivation" activation
      WHERE activation."sourceId" = "FestivalSource".id AND activation.revision IS NOT NULL)
  `;
  const clock = Prisma.sql`(${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const timing = pin?.manual
    ? Prisma.sql`
      (${pin.manual === "refresh" ? Prisma.sql`"nextRunAt" IS NULL OR "nextRunAt" <= ${clock} OR` : Prisma.empty}
      ("nextRunAt" > ${clock}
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
      )
    `
    : Prisma.sql`("nextRunAt" IS NULL OR "nextRunAt" <= ${clock})`;
  const expires = new Date(now.getTime() + ttlMs);
  const rows = await db.$queryRaw<ClaimedSource[]>`
    WITH due AS (
      SELECT id FROM "FestivalSource"
      WHERE enabled = true AND "configurationBackfilledAt" IS NOT NULL
        AND "festivalId" IS NOT NULL AND "editionId" IS NOT NULL
        AND "parserKey" IS NOT NULL AND "cadenceSeconds" > 0
        ${scope}
        AND ${timing}
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${clock})
      ORDER BY "nextRunAt" ASC NULLS FIRST, id ASC
      ${pin?.manual === "early" ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR UPDATE SKIP LOCKED`}
      LIMIT 1
    )
    UPDATE "FestivalSource" AS source
    SET "leaseOwner" = ${owner},
        "leaseExpiresAt" = (${expires.toISOString()}::timestamptz AT TIME ZONE 'UTC'),
        "updatedAt" = (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'),
        "leaseRecipeRevision" = ${pin?.revision ?? null},
        "leaseRecipeGeneration" = ${pin?.generation ?? null},
        "leaseRecipeAttemptId" = ${pin?.attemptId ?? null},
        "reviewPinId" = NULL
    FROM due WHERE source.id = due.id
    RETURNING source.id, source."updatedAt", source."editionId", source."nextRunAt"
  `;
  return rows;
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
  db: PrismaClient,
  lease: LeaseIdentity,
  ttlMs: number,
  recipePin: RecipeAttemptPin,
): Promise<boolean> {
  const { id, owner, updatedAt } = lease;
  validateOwner(owner);
  validateNow(updatedAt);
  if (!id || !Number.isInteger(ttlMs) || ttlMs < 30_000 || ttlMs > 30 * 60_000)
    throw new Error("Invalid ingestion lease renewal");
  const claimedAt = updatedAt.toISOString();
  const { sourceId, revision, generation, attemptId } = recipePin;
  if (!matchesRecipeSource(id, { sourceId, revision, generation, attemptId })) return false;

  return db.$transaction(async (tx) => {
    // Match the native claim lock order: selection before the source. Never extend a lease
    // based on an unlocked selection snapshot taken before a rollback.
    const [active] = await tx.$queryRaw<{ sourceId: string }[]>`
      SELECT "sourceId" FROM "ImporterRecipeActivation"
      WHERE "sourceId" = ${id} AND "revision" = ${revision} AND "generation" = ${generation}
      FOR SHARE
    `;
    if (!active) return false;
    return extendSourceLease(
      tx,
      { id, owner, claimedAt },
      ttlMs,
      Prisma.sql`
      AND "leaseRecipeAttemptId" = ${attemptId}
      AND "leaseRecipeRevision" = ${revision} AND "leaseRecipeGeneration" = ${generation}
    `,
    );
  });
}

async function extendSourceLease(
  db: LeaseWriteClient,
  { id, owner, claimedAt }: { id: string; owner: string; claimedAt: string },
  ttlMs: number,
  pinFence: Prisma.Sql,
) {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    WITH locked AS MATERIALIZED (
      SELECT id, "leaseExpiresAt" FROM "FestivalSource"
      WHERE id = ${id} AND "leaseOwner" = ${owner}
        AND "updatedAt" = (${claimedAt}::timestamptz AT TIME ZONE 'UTC')
        AND enabled = true AND "configurationBackfilledAt" IS NOT NULL
        AND "festivalId" IS NOT NULL AND "editionId" IS NOT NULL
        AND "parserKey" IS NOT NULL AND "cadenceSeconds" > 0
        ${pinFence}
      FOR NO KEY UPDATE
    )
    UPDATE "FestivalSource" source
    SET "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + (${ttlMs}::int * interval '1 millisecond')
    FROM locked WHERE source.id = locked.id
      AND locked."leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    RETURNING source.id
  `;
  return rows.length === 1;
}

/** Recipe acknowledgements must use the exact selection pinned at attempt start. */
export async function completeRecipeSourceLease(
  db: LeaseWriteClient,
  completion: Completion,
  pin: RecipeAttemptPin,
  stagedCandidateId?: string,
  preservedNextRunAt?: Date | null,
): Promise<boolean> {
  if (!matchesRecipeSource(completion.id, pin)) return false;
  if (preservedNextRunAt) validateNow(preservedNextRunAt);

  // Serialize with activation/rollback through the selection row. A snapshot read alone
  // would allow an acknowledgement to observe the old generation during an uncommitted switch.
  return acknowledgeSourceLease(
    db,
    completion,
    Prisma.sql`
    AND "leaseRecipeAttemptId" = ${pin.attemptId}
    AND "leaseRecipeRevision" = ${pin.revision} AND "leaseRecipeGeneration" = ${pin.generation}
    ${
      preservedNextRunAt === undefined
        ? Prisma.empty
        : Prisma.sql`AND "nextRunAt" IS NOT DISTINCT FROM
            (${preservedNextRunAt?.toISOString() ?? null}::timestamptz AT TIME ZONE 'UTC')`
    }
    AND EXISTS (
      SELECT 1 FROM "ImporterRecipeActivation"
      WHERE "sourceId" = ${pin.sourceId} AND "revision" = ${pin.revision} AND "generation" = ${pin.generation}
      FOR SHARE
    )
    AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    ${
      stagedCandidateId === undefined
        ? Prisma.empty
        : Prisma.sql`
      AND EXISTS (
        SELECT 1 FROM "IngestionCandidate" candidate
        JOIN "IngestionAttempt" attempt ON attempt.id = candidate."attemptId"
        JOIN "ImporterRecipeCaptureRun" capture ON capture.id = attempt."recipeCaptureId"
        WHERE candidate.id = ${stagedCandidateId} AND capture."attemptPinId" = ${pin.attemptId}
          AND attempt.status = 'REVIEW' AND candidate."reviewState" = 'PENDING'
          AND candidate."publishable" = false AND candidate."publishedAt" IS NULL
          AND candidate."reviewedAt" IS NULL AND candidate."reviewActor" IS NULL
          AND capture."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        FOR SHARE OF candidate
      )
    `
    }
  `,
    stagedCandidateId === undefined ? null : attemptReviewPin(pin, completion.outcome),
    preservedNextRunAt !== undefined,
  );
}

function attemptReviewPin(pin: RecipeAttemptPin, outcome: Completion["outcome"]) {
  if (outcome !== "success" && outcome !== "parser_error" && outcome !== "fetch_error")
    throw new Error("Invalid staged recipe completion outcome");
  return pin.attemptId;
}

async function acknowledgeSourceLease(
  db: LeaseWriteClient,
  completion: Completion,
  selectionFence: Prisma.Sql,
  reviewPinId: string | null = null,
  earlyObservation = false,
): Promise<boolean> {
  const { id, owner, now, updatedAt, outcome } = completion;
  validateOwner(owner);
  validateNow(now);
  validateNow(updatedAt);
  if (!id) throw new Error("Invalid ingestion completion");
  if (outcome === "deferred") {
    validateNow(completion.retryAt);
    if (completion.retryAt <= now) throw new Error("Invalid ingestion deferral");
    const deferred = await db.$queryRaw<Array<{ id: string }>>`
      UPDATE "FestivalSource"
      SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
          "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL,
          "nextRunAt" = CASE WHEN ${earlyObservation}
            THEN (${completion.retryAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')
            ELSE greatest("nextRunAt", ${completion.retryAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          END
      WHERE id = ${id} AND "leaseOwner" = ${owner} AND enabled = true
        AND "configurationBackfilledAt" IS NOT NULL
        AND "updatedAt" = (${updatedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')
        ${selectionFence}
      RETURNING id
    `;
    return deferred.length === 1;
  }
  if (
    !["success", "fetch_error", "parser_error", "pre_attempt_error", "post_attempt_error"].includes(
      outcome,
    )
  )
    throw new Error("Invalid ingestion completion");
  const success = outcome === "success";
  const rows = await db.$queryRaw<Array<{ id: string }>>`

    UPDATE "FestivalSource"
    SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
        "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL,
        "reviewPinId" = ${reviewPinId},
        "lastAttemptAt" = (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC'),
        "lastSuccessAt" = CASE WHEN
${success}
 THEN (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC') ELSE "lastSuccessAt" END,
        "lastError" = CASE WHEN
${success}
 THEN NULL ELSE
${outcome}
 END,
        "failureStartedAt" = CASE WHEN
${success}
 THEN NULL ELSE CASE WHEN "consecutiveFailures" = 0 THEN (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC') ELSE COALESCE("failureStartedAt", (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC')) END END,
        "deprecatedAt" = CASE WHEN
${success}
 THEN NULL
          WHEN (CASE WHEN "consecutiveFailures" = 0 THEN (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC') ELSE COALESCE("failureStartedAt", (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC')) END) <= (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC') - make_interval(secs => ${DEPRECATED_AFTER_MS / 1000})
          THEN COALESCE("deprecatedAt", (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC')) ELSE "deprecatedAt" END,
        "consecutiveFailures" = CASE WHEN
${success}
 THEN 0 ELSE "consecutiveFailures" + 1 END,
        "nextRunAt" = CASE WHEN ${success && earlyObservation} THEN "nextRunAt" WHEN
${success}

          THEN (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC') + make_interval(secs => "cadenceSeconds")
          ELSE (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC') + make_interval(secs => (${FAILURE_INTERVALS_SECONDS}::int[])[
            least("consecutiveFailures" + 1, ${FAILURE_INTERVALS_SECONDS.length}::int)
          ])
        END,
        "updatedAt" = (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC')
    WHERE id =
${id}
 AND "leaseOwner" =
${owner}

      AND "leaseExpiresAt" > (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC')
      AND enabled = true AND "configurationBackfilledAt" IS NOT NULL
      AND "updatedAt" = (
${updatedAt.toISOString()}
::timestamptz AT TIME ZONE 'UTC')
      ${selectionFence}
    RETURNING id

`;
  return rows.length === 1;
}

/** Cleanup after fenced completion fails: remove only this worker's lease.
 * Never advance the schedule, overwrite an operator edit, or clear a reclaimed owner. */
export async function releaseOwnedSourceLease(
  db: PrismaClient,
  lease: Pick<LeaseIdentity, "id" | "owner">,
): Promise<boolean> {
  validateOwner(lease.owner);
  if (!lease.id) throw new Error("Invalid ingestion lease release");
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    UPDATE "FestivalSource" SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
        "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL
    WHERE id = ${lease.id} AND "leaseOwner" = ${lease.owner}
    RETURNING id
  `;
  return rows.length === 1;
}
