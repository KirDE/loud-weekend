import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { readRecipeCatalogueContext } from "./catalogue-context.ts";
import { replayStoredRecipeCaptures } from "./capture-store.ts";

type ReviewBlocker =
  | "replayUnavailable"
  | "missingBaseline"
  | "incompleteCollection"
  | "attemptNotCurrent"
  | "catalogueChanged"
  | "captureExpired";

async function databaseTime(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS now`;
  return row.now;
}

/**
 * Assess a retained capture before staging a new recipe candidate. This is a read-only
 * snapshot, not an authorization receipt: any writer must check again in its own transaction.
 */
export async function inspectRecipeReviewInput(
  db: PrismaClient,
  key: { id: string; actorId: string },
) {
  const request = { id: key.id, actorId: key.actorId };
  const blocked = (reason: ReviewBlocker) => ({ status: "blocked" as const, reason });
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const now = await databaseTime(tx);
      const replay = await replayStoredRecipeCaptures(tx, request, now.toISOString());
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
      const entry = preview.documents[0]; // The registered entry is always the first, required step.
      if (!entry || !preview.requiredCollectionComplete) return blocked("incompleteCollection");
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
          deprecatedAt: null,
          updatedAt: new Date(attempt.claimedAt),
          leaseRecipeAttemptId: attempt.id,
          leaseRecipeRevision: attempt.revision,
          leaseRecipeGeneration: attempt.generation,
          leaseOwner: { not: null },
          recipeActivation: { is: { revision: attempt.revision, generation: attempt.generation } },
        },
        select: { leaseExpiresAt: true },
      });
      if (!source?.leaseExpiresAt) return blocked("attemptNotCurrent");
      const current = await readRecipeCatalogueContext(tx, attempt.editionId);
      if (!isDeepStrictEqual(current, baseline)) return blocked("catalogueChanged");
      const { expiresAt, manifestSha256 } = await tx.importerRecipeCaptureRun.findUniqueOrThrow({
        where: { id: request.id },
        select: { expiresAt: true, manifestSha256: true },
      });
      const checkedAt = await databaseTime(tx);
      if (expiresAt <= checkedAt) return blocked("captureExpired");
      if (source.leaseExpiresAt <= checkedAt) return blocked("attemptNotCurrent");
      return {
        status: "apparentMatch" as const,
        checkedAt: checkedAt.toISOString(),
        captureId: request.id,
        manifestSha256,
        attempt,
        preview,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
