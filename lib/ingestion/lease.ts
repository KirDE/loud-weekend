import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { isPrismaSerializationConflict } from "../prisma-errors.ts";
import type { readActiveStoredRecipe } from "./recipes/activation.ts";
import { programCatalogueVersion, type ProgramAuthority } from "./recipes/program-selection.ts";
import {
  readRecipeCatalogueContext,
  RecipeCatalogueContextError,
} from "./recipes/catalogue-context.ts";
import type { z } from "zod";
import type { ImporterRecipe, recipeProgram } from "./recipes/schema.ts";
import { RecipeNotApplicableError } from "./recipes/drafts.ts";

type SourceScope = { editionId: string; sourceId: string };
type ClaimOptions = {
  owner: string;
  now: Date;
  limit: number;
  ttlMs: number;
  manualSource?: SourceScope;
};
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
::timestamptz AT TIME ZONE 'UTC') - interval '21 days'
    AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= (
${now.toISOString()}
::timestamptz AT TIME ZONE 'UTC'))
`;
}

type SourceLease = { id: string; updatedAt: Date };
type ClaimedSource = SourceLease & { editionId: string; nextRunAt: Date | null };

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

/** Legacy-only claim, including the guarded manual refresh. No override of an active recipe. */
export async function claimDueSources(
  db: PrismaClient,
  options: ClaimOptions,
): Promise<SourceLease[]> {
  const intent = snapshotClaimOptions(options);
  if (!intent.manualSource) await markDeprecatedSources(db, intent.now);
  const claims = await claimInSnapshot(db, (tx) => claimSources(tx, intent, null));
  return claims.map(({ id, updatedAt }) => ({ id, updatedAt }));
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
  const { readActiveStoredRecipe } = await import("./recipes/activation.ts");
  return claimInSnapshot(db, async (tx) => {
    const selection = await readActiveStoredRecipe(tx, sourceId, "lease-claim");
    if (!selection || selection.editionId !== editionId) return null;
    const pin =
      selection.kind === "program"
        ? attemptPin(selection)
        : { ...selection, attemptId: randomUUID() };
    const options = { owner, ttlMs, now: new Date(), limit: 1 };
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
  const { readActiveStoredRecipe } = await import("./recipes/activation.ts");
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
    limit: 1,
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

/** One bounded, ordered due claim. Selection, catalogue baseline and pin share one DB snapshot. */
export async function claimNextDueSource(
  db: PrismaClient,
  options: Omit<ClaimOptions, "limit" | "manualSource">,
) {
  const { owner, now, ttlMs } = options;
  const bounded = snapshotClaimOptions({ owner, now, ttlMs, limit: 1 });
  const { readActiveStoredRecipe } = await import("./recipes/activation.ts");
  await markDeprecatedSources(db, bounded.now);
  return claimInSnapshot(db, async (tx) => {
    const [due] = await claimSources(tx, bounded, "scheduled");
    if (!due) return null;
    const { id, updatedAt, editionId } = due;
    const lease = { id, updatedAt, owner: bounded.owner };
    // Do not lock the selection row after taking the source lock (inverse order).
    // Activation writes the source row in its own transaction so a stale snapshot
    // cannot claim it, even when the selection was just inserted for the first time.
    const attempt = await (async () => {
      try {
        const selection = await readActiveStoredRecipe(tx, id, "preview");
        if (!selection) return null;
        if (selection.editionId !== editionId)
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
        // The claim and its pre-attempt backoff commit together. The source is
        // still locked and no recipe lease or attempt has been installed.
        const recorded = await completeSourceLease(tx, {
          ...lease,
          now: bounded.now,
          outcome: "pre_attempt_error",
        });
        if (!recorded) throw error;
        return { kind: "recipeBlocked" as const, reason };
      }
    })();
    if (!attempt) return { kind: "legacy" as const, lease };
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

function snapshotClaimOptions({ owner, now, limit, ttlMs, manualSource }: ClaimOptions) {
  validateNow(now);
  const intent = {
    owner,
    now: new Date(now.getTime()),
    limit,
    ttlMs,
    manualSource: manualSource && {
      sourceId: manualSource.sourceId,
      editionId: manualSource.editionId,
    },
  };
  validateClaimOptions(intent);
  return intent;
}

function validateClaimOptions({ owner, now, limit, ttlMs }: ClaimOptions) {
  validateOwner(owner);
  validateNow(now);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error("Invalid ingestion batch size");
  if (!Number.isInteger(ttlMs) || ttlMs < 30_000 || ttlMs > 30 * 60_000)
    throw new Error("Invalid ingestion lease duration");
}

async function claimSources(
  db: LeaseWriteClient,
  { owner, now, limit, ttlMs, manualSource }: ClaimOptions,
  mode:
    (RecipeAttemptPin & { editionId: string; manual?: "early" | "refresh" }) | "scheduled" | null,
): Promise<ClaimedSource[]> {
  const pin = typeof mode === "object" ? mode : null;
  const legacyOnly =
    mode === null
      ? Prisma.sql`AND NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeActivation" activation
        WHERE activation."sourceId" = "FestivalSource".id AND activation.revision IS NOT NULL
      )`
      : Prisma.empty;
  const exactSource = pin ?? manualSource;
  const scope = exactSource
    ? Prisma.sql`
    AND id = ${exactSource.sourceId} AND "editionId" = ${exactSource.editionId}
    AND EXISTS (SELECT 1 FROM "FestivalEdition" edition
      WHERE edition.id = "FestivalSource"."editionId" AND edition."recordState" = 'CURRENT'
        AND edition.year = "FestivalSource"."editionYear" AND edition."festivalId" = "FestivalSource"."festivalId")
  `
    : Prisma.empty;
  // An explicit manual refresh can run before a healthy source's cadence, but
  // it must share the normal lock and never jump a failed source's backoff.
  const healthyManualSource = manualSource
    ? Prisma.sql`OR "consecutiveFailures" = 0`
    : Prisma.empty;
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
    : Prisma.sql`("nextRunAt" IS NULL OR "nextRunAt" <= ${clock} ${healthyManualSource})`;
  const expires = new Date(now.getTime() + ttlMs);
  const rows = await db.$queryRaw<ClaimedSource[]>`
    WITH due AS (
      SELECT id FROM "FestivalSource"
      WHERE enabled = true AND "configurationBackfilledAt" IS NOT NULL
        AND "festivalId" IS NOT NULL AND "editionId" IS NOT NULL
        AND "parserKey" IS NOT NULL AND "cadenceSeconds" > 0
        ${scope}
        ${legacyOnly}
        AND ${timing}
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${clock})
      ORDER BY "nextRunAt" ASC NULLS FIRST, id ASC
      ${pin?.manual === "early" ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR UPDATE SKIP LOCKED`}
      LIMIT ${limit}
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

/** Compatibility for existing callers needing just IDs. */
export async function claimDueSourceIds(
  db: PrismaClient,
  options: ClaimOptions,
): Promise<string[]> {
  return (await claimDueSources(db, options)).map(({ id }) => id);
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

/** Extend only expiry; a recipe renewal must use the original pin and still-current selection. */
export async function renewSourceLease(
  db: PrismaClient,
  lease: LeaseIdentity,
  ttlMs: number,
  recipePin?: RecipeAttemptPin,
): Promise<boolean> {
  const { id, owner, updatedAt } = lease;
  validateOwner(owner);
  validateNow(updatedAt);
  if (!id || !Number.isInteger(ttlMs) || ttlMs < 30_000 || ttlMs > 30 * 60_000)
    throw new Error("Invalid ingestion lease renewal");
  const claimedAt = updatedAt.toISOString();
  if (!recipePin)
    return extendSourceLease(
      db,
      { id, owner, claimedAt },
      ttlMs,
      Prisma.sql`AND "leaseRecipeRevision" IS NULL`,
    );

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

/** A failed/missed heartbeat fails closed; no timer can revive an expired lease. */
export function startSourceLeaseRenewal(
  db: PrismaClient,
  lease: LeaseIdentity,
  { intervalMs = 5 * 60_000, ttlMs = 30 * 60_000, maxLifetimeMs = 2 * 60 * 60_000 } = {},
) {
  if (
    !Number.isInteger(ttlMs) ||
    ttlMs < 30_000 ||
    ttlMs > 30 * 60_000 ||
    !Number.isInteger(intervalMs) ||
    intervalMs < 1 ||
    intervalMs >= ttlMs / 2 ||
    !Number.isInteger(maxLifetimeMs) ||
    maxLifetimeMs < ttlMs
  )
    throw new Error("Invalid ingestion lease heartbeat");
  const deadline = Date.now() + maxLifetimeMs;
  let stopped = false;
  let lost = false;
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (stopped || lost || pending) return;
    if (Date.now() >= deadline) {
      lost = true;
      return;
    }
    pending = renewSourceLease(db, lease, ttlMs)
      .then(
        (active) => {
          if (!active) lost = true;
        },
        () => {
          lost = true;
        },
      )
      .finally(() => {
        pending = undefined;
      });
  }, intervalMs);
  return {
    assertActive() {
      if (lost || Date.now() >= deadline)
        throw new Error("Ingestion source lease renewal failed or lifetime exceeded");
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (pending) await pending;
      if (lost || Date.now() >= deadline)
        throw new Error("Ingestion source lease renewal failed or lifetime exceeded");
    },
  };
}

/** Fenced acknowledgement; expired/reclaimed work may not advance the schedule or clear a new lease. */
export async function completeSourceLease(
  db: LeaseWriteClient,
  completion: Exclude<Completion, { outcome: "deferred" }>,
): Promise<boolean> {
  return acknowledgeSourceLease(db, completion, Prisma.sql`AND "leaseRecipeRevision" IS NULL`);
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
::timestamptz AT TIME ZONE 'UTC') - interval '21 days'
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
::timestamptz AT TIME ZONE 'UTC') + make_interval(secs => CASE "consecutiveFailures"
WHEN 0 THEN 3600 WHEN 1 THEN 21600 WHEN 2 THEN 86400 WHEN 3 THEN 259200
ELSE 604800 END)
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
