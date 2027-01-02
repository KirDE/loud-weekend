import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  matchesRecipeStagingAudit,
  readRecipeSupersession,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
  recipeReviewPublicationKey,
  recipeSupersessionIntent,
  rejectionAction,
  supersessionAction,
} from "./review-receipt.ts";
import { within } from "../../transaction-bridge.ts";

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });

/** Close the exact unpublished work of a selection generation which can never be reactivated. */
export async function supersedeRecipeReview(
  db: PrismaClient,
  input: { candidateId: string; actorId: string; intent: z.input<typeof recipeSupersessionIntent> },
) {
  const { candidateId, actorId } = input;
  const intent = recipeSupersessionIntent.parse(input.intent);
  const { expectedGeneration, reason, ...expectedLineage } = intent;
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const candidate = await readStagedRecipeDecisionCandidate(await within(tx), candidateId);
      const previous = await readRecipeSupersession(await within(tx), candidateId, candidate);
      if (previous.status !== "missing") {
        return previous.status === "superseded" &&
          previous.actorId === actorId &&
          isDeepStrictEqual(previous.intent, intent)
          ? { status: "superseded" as const, ...previous.receipt }
          : blocked("decisionConflict");
      }

      if (
        !candidate ||
        candidate.reviewState !== "PENDING" ||
        candidate.publishable ||
        candidate.publishedAt ||
        candidate.reviewActor ||
        candidate.reviewedAt
      )
        return blocked("candidateNotPending");
      const lineage = recipeCandidateLineage(candidate);
      if (!lineage || !isDeepStrictEqual(lineage, expectedLineage))
        return blocked("captureMismatch");
      if (expectedGeneration <= lineage.generation) return blocked("attemptNotSuperseded");

      // Keep approval/claim lock order: selection, source, then candidate.
      // A competing selection changes the row version and invalidates this decision.
      const [selection] = await tx.$queryRaw<{ sourceId: string }[]>`
      SELECT "sourceId" FROM "ImporterRecipeActivation"
      WHERE "sourceId" = ${lineage.sourceId} AND "generation" = ${expectedGeneration}
      FOR SHARE
    `;
      if (!selection) return blocked("selectionChanged");
      const [source] = await tx.$queryRaw<
        {
          leaseRecipeAttemptId: string | null;
          leaseExpiresAt: Date | null;
        }[]
      >`
      SELECT "leaseRecipeAttemptId", "leaseExpiresAt" FROM "FestivalSource"
      WHERE id = ${lineage.sourceId} FOR SHARE
    `;
      if (!source) return blocked("selectionChanged");
      const [clock] = await tx.$queryRaw<
        [{ now: Date }]
      >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
      if (
        source.leaseRecipeAttemptId === lineage.attemptPinId &&
        source.leaseExpiresAt &&
        source.leaseExpiresAt > clock.now
      )
        return blocked("attemptLeaseLive");
      if (!(await matchesRecipeStagingAudit(await within(tx), candidateId, lineage)))
        return blocked("stagingMismatch");
      const priorDecision = await tx.adminAuditEntry.findFirst({
        where: {
          target: candidateId,
          OR: [
            { action: rejectionAction },
            { action: { startsWith: "ingestion.recipe.approve-" } },
          ],
        },
        select: { id: true },
      });
      if (
        priorDecision ||
        (await tx.catalogPublication.findUnique({
          where: { sourceId: recipeReviewPublicationKey(candidateId) },
          select: { id: true },
        }))
      )
        return blocked("decisionConflict");

      const updated = await tx.ingestionCandidate.updateMany({
        where: {
          id: candidateId,
          reviewState: "PENDING",
          publishable: false,
          publishedAt: null,
          reviewActor: null,
          reviewedAt: null,
          attempt: { status: "REVIEW", recipeCaptureId: lineage.captureId },
        },
        data: { reviewState: "SUPERSEDED", reviewActor: actorId, reviewedAt: clock.now },
      });
      if (updated.count !== 1) return blocked("candidateNotPending");
      const reviewedAt = clock.now.toISOString();
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: supersessionAction,
          target: candidateId,
          resourceKey: lineage.sourceId,
          beforeValue: { reviewState: "PENDING" },
          afterValue: { reviewState: "SUPERSEDED" },
          metadata: { version: 1, intent, reviewedAt },
        },
        select: { id: true },
      });
      return {
        status: "superseded" as const,
        auditId: audit.id,
        reviewedAt,
        reason,
        generation: lineage.generation,
        expectedGeneration,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
