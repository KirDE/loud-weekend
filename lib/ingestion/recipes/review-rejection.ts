import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { lockRecipeReviewAdministrator, lockRecipeReviewInput } from "./review-preflight.ts";

const rejectionAction = "ingestion.recipe.reject";
const reasonCode = z.enum(["insufficientEvidence", "conflictingEvidence", "outOfScope"]);
type RejectionInput = {
  candidateId: string;
  captureId: string;
  manifestSha256: string;
  actorId: string;
  reason: z.infer<typeof reasonCode>;
};

/**
 * Reject a pending recipe candidate without admitting it to publication. Repeating the exact
 * intent returns its historical audit receipt, not a new decision or a current applicability check.
 */
export async function rejectRecipeReview(db: PrismaClient, input: RejectionInput) {
  const { candidateId, actorId, captureId, manifestSha256 } = input;
  const intent = { captureId, manifestSha256, reason: reasonCode.parse(input.reason) };
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const receipt = await tx.adminAuditEntry.findFirst({
        where: { action: rejectionAction, target: candidateId },
        select: { id: true, actorId: true, metadata: true },
      });
      if (receipt) {
        const { metadata } = receipt;
        const recordedIntent =
          metadata && typeof metadata === "object" && !Array.isArray(metadata)
            ? metadata.intent
            : null;
        return receipt.actorId === actorId && isDeepStrictEqual(recordedIntent, intent)
          ? { status: "rejected" as const, auditId: receipt.id }
          : { status: "blocked" as const, reason: "decisionConflict" as const };
      }

      const match = await lockRecipeReviewInput(tx, { id: captureId, actorId });
      if (match.status !== "stagingMatch") return match;
      if (match.manifestSha256 !== manifestSha256) {
        return { status: "blocked" as const, reason: "captureMismatch" as const };
      }
      const updated = await tx.ingestionCandidate.updateMany({
        where: {
          id: candidateId,
          reviewState: "PENDING",
          publishable: false,
          publishedAt: null,
          attempt: { recipeCaptureId: captureId, status: "REVIEW" },
        },
        data: {
          reviewState: "REJECTED",
          reviewActor: actorId,
          reviewedAt: new Date(match.checkedAt),
        },
      });
      if (updated.count !== 1) {
        return { status: "blocked" as const, reason: "candidateNotPending" as const };
      }

      const { attempt, preview } = match;
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: rejectionAction,
          target: candidateId,
          beforeValue: { reviewState: "PENDING" },
          afterValue: { reviewState: "REJECTED" },
          metadata: {
            version: 1,
            intent,
            attemptPinId: attempt.id,
            sourceId: attempt.sourceId,
            editionId: attempt.editionId,
            generation: attempt.generation,
            bindingRevision: preview.bindingRevision,
            recipeRevision: preview.recipeRevision,
          },
        },
        select: { id: true },
      });
      return { status: "rejected" as const, auditId: audit.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
