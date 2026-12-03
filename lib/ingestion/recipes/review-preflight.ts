import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { readRecipeCatalogueContext } from "./catalogue-context.ts";
import {
  readWorkerRecipeCaptures,
  replayStoredRecipeCaptures,
  type CaptureAttempt,
} from "./capture-store.ts";
import { requireRecipeAdministrator } from "./drafts.ts";
import {
  matchRecipeRejectionReceipt,
  readRecipeRejectionReceipt,
  readStagedRecipeDecisionCandidate,
} from "./review-receipt.ts";

type ReviewBlocker =
  | "replayUnavailable"
  | "missingBaseline"
  | "incompleteCollection"
  | "attemptNotCurrent"
  | "catalogueChanged"
  | "captureExpired";

async function databaseTime(tx: Prisma.TransactionClient) {
  // The pg adapter normalizes timestamp results to UTC; convert the DB clock first.
  const [row] = await tx.$queryRaw<
    [{ now: Date }]
  >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  return row.now;
}

type ReviewKey = { id: string; actorId: string };
type WorkerReviewKey = { id: string; worker: CaptureAttempt };

async function checkRecipeReviewInput<Match extends "apparentMatch" | "stagingMatch">(
  tx: Prisma.TransactionClient,
  request: ReviewKey | WorkerReviewKey,
  matched: Match,
  allowCompleted = false,
) {
  const lock = matched === "stagingMatch";
  const blocked = (reason: ReviewBlocker) => ({ status: "blocked" as const, reason });
  const now = await databaseTime(tx);
  const worker = "worker" in request ? request.worker : null;
  const replay =
    "worker" in request
      ? await readWorkerRecipeCaptures(tx, request.id, request.worker, now.toISOString())
      : await replayStoredRecipeCaptures(tx, request, now.toISOString());
  if (replay.status !== "replayed") {
    return blocked(
      replay.status === "unavailable" && replay.reason === "expired"
        ? "captureExpired"
        : "replayUnavailable",
    );
  }
  const { attempt, preview } = replay;
  const baseline = attempt?.catalogueContext;
  // Version 1 lacks artist aliases. Do not silently fill that gap with current data.
  if (!attempt || baseline?.version !== 2) return blocked("missingBaseline");
  if (worker && worker.updatedAt.toISOString() !== attempt.claimedAt)
    return blocked("attemptNotCurrent");
  const entry = preview.documents[0]; // The registered entry is always the first, required step.
  if (!entry || !preview.requiredCollectionComplete) return blocked("incompleteCollection");
  if (lock) {
    // Match activation and claim ordering. Concurrent selection or source changes
    // after the transaction snapshot abort rather than authorizing stale evidence.
    const [selection] = await tx.$queryRaw<{ sourceId: string }[]>`
      SELECT "sourceId" FROM "ImporterRecipeActivation"
      WHERE "sourceId" = ${attempt.sourceId} AND revision = ${attempt.revision}
        AND generation = ${attempt.generation}
      FOR SHARE
    `;
    if (!selection) return blocked("attemptNotCurrent");
    const [binding] = await tx.$queryRaw<{ id: string }[]>`
      SELECT source.id FROM "FestivalSource" source
      JOIN "FestivalEdition" edition ON edition.id = source."editionId"
      WHERE source.id = ${attempt.sourceId} AND edition.id = ${attempt.editionId}
      FOR SHARE OF source, edition
    `;
    if (!binding) return blocked("attemptNotCurrent");
  }
  const liveClaim = {
    updatedAt: new Date(attempt.claimedAt),
    leaseRecipeAttemptId: attempt.id,
    leaseRecipeRevision: attempt.revision,
    leaseRecipeGeneration: attempt.generation,
    leaseOwner: worker ? worker.owner : { not: null },
  };
  const source = await tx.festivalSource.findFirst({
    where: {
      id: attempt.sourceId,
      url: entry.url,
      editionId: attempt.editionId,
      editionYear: baseline.year,
      festivalId: baseline.festivalId,
      edition: { is: { recordState: "CURRENT", year: baseline.year } },
      enabled: true,
      configurationBackfilledAt: { not: null },
      // Deprecation controls probe cadence, not the applicability of the exact
      // probe or of supported evidence from a completed partial probe.
      OR: [liveClaim, ...(allowCompleted ? [{ reviewPinId: attempt.id, leaseOwner: null }] : [])],
      recipeActivation: { is: { revision: attempt.revision, generation: attempt.generation } },
    },
    select: {
      leaseExpiresAt: true,
      festivalSlug: true,
      reviewPinId: true,
      updatedAt: true,
      lastAttemptAt: true,
    },
  });
  if (!source) return blocked("attemptNotCurrent");
  const completed =
    allowCompleted &&
    source.reviewPinId === attempt.id &&
    source.leaseExpiresAt === null &&
    source.lastAttemptAt?.getTime() === source.updatedAt.getTime();
  const current = await readRecipeCatalogueContext(tx, attempt.editionId);
  if (!isDeepStrictEqual(current, baseline)) return blocked("catalogueChanged");
  const { expiresAt, manifestSha256 } = await tx.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: request.id },
    select: { expiresAt: true, manifestSha256: true },
  });
  const checkedAt = await databaseTime(tx);
  if (expiresAt <= checkedAt) return blocked("captureExpired");
  if (!completed && (!source.leaseExpiresAt || source.leaseExpiresAt <= checkedAt))
    return blocked("attemptNotCurrent");
  return {
    status: matched,
    checkedAt: checkedAt.toISOString(),
    captureId: request.id,
    festivalSlug: source.festivalSlug,
    entryUrl: entry.url,
    manifestSha256,
    attempt,
    preview,
  };
}

function inReviewSnapshot<T>(db: PrismaClient, read: (tx: Prisma.TransactionClient) => Promise<T>) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return read(tx);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/**
 * Assess a retained capture before staging a new recipe candidate. This is a read-only
 * snapshot, not an authorization receipt: any writer must check again in its own transaction.
 */
export async function inspectRecipeReviewInput(db: PrismaClient, key: ReviewKey) {
  const request = { id: key.id, actorId: key.actorId };
  return inReviewSnapshot(db, (tx) => checkRecipeReviewInput(tx, request, "apparentMatch"));
}

/** Read the disposition of one staged recipe candidate without returning captured documents. */
export async function inspectStagedRecipeReview(
  db: PrismaClient,
  { candidateId, actorId }: { candidateId: string; actorId: string },
) {
  return inReviewSnapshot(db, async (tx) => {
    await requireRecipeAdministrator(tx, actorId);
    const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
    const capture = candidate?.attempt.recipeCapture;
    if (!candidate || !capture) return { status: "notFound" as const };
    const { id: captureId, manifestSha256 } = capture;
    if (candidate.publishable || candidate.publishedAt) return { status: "invalid" as const };
    if (candidate.reviewState === "REJECTED") {
      const receipt = await readRecipeRejectionReceipt(tx, candidateId);
      const rejection = matchRecipeRejectionReceipt(candidate, receipt);
      if (!rejection) return { status: "invalid" as const };
      return { status: "rejected" as const, captureId, manifestSha256, ...rejection };
    }
    if (
      candidate.reviewState !== "PENDING" ||
      candidate.reviewedAt ||
      candidate.reviewActor !== null
    ) {
      return { status: "invalid" as const };
    }
    const match = await checkRecipeReviewInput(
      tx,
      { id: captureId, actorId },
      "apparentMatch",
      true,
    );
    return match.status === "blocked"
      ? { status: "pendingBlocked" as const, captureId, reason: match.reason }
      : { status: "pendingMatch" as const, captureId, manifestSha256: match.manifestSha256 };
  });
}

export async function lockRecipeReviewAdministrator(tx: Prisma.TransactionClient, actorId: string) {
  const [administrator] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "User" WHERE id = ${actorId} AND role = 'ADMIN' FOR SHARE
  `;
  if (!administrator) throw new Error("Recipe review requires an administrator");
}

/**
 * Revalidate in the serializable candidate-staging transaction, before taking any source
 * or catalogue locks. The result is valid only in that transaction and cannot authorize publication.
 */
export async function lockRecipeReviewInput(
  tx: Prisma.TransactionClient,
  key: ReviewKey | WorkerReviewKey,
  scope: "staging" | "decision" = "staging",
) {
  const [settings] = await tx.$queryRaw<{ isolation: string }[]>`
    SELECT current_setting('transaction_isolation') AS isolation
  `;
  if (settings?.isolation !== "serializable") {
    throw new Error("Recipe candidate staging requires a serializable transaction");
  }
  if ("actorId" in key) await lockRecipeReviewAdministrator(tx, key.actorId);
  return checkRecipeReviewInput(tx, key, "stagingMatch", scope === "decision");
}
