import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { lockRecipeReviewAdministrator, lockRecipeReviewInput } from "./review-preflight.ts";
import {
  matchRecipeRejectionReceipt,
  readRecipeRejectionReceipt,
  readStagedRecipeDecisionCandidate,
  recipeRejectionReason,
  rejectionAction,
} from "./review-receipt.ts";
import { within } from "../../transaction-bridge.ts";

type RejectionInput = {
  candidateId: string;
  captureId: string;
  manifestSha256: string;
  actorId: string;
  reason: z.infer<typeof recipeRejectionReason>;
};

/**
 * Reject a pending recipe candidate without admitting it to publication. Repeating the exact
 * intent returns its historical audit receipt, not a new decision or a current applicability check.
 */
export async function rejectRecipeReview(db: PrismaClient, input: RejectionInput) {
  const { candidateId, actorId, captureId, manifestSha256 } = input;
  const intent = { captureId, manifestSha256, reason: recipeRejectionReason.parse(input.reason) };
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const receipt = await readRecipeRejectionReceipt(await within(tx), candidateId);
      if (receipt.status !== "missing") {
        if (
          receipt.status === "recorded" &&
          receipt.actorId === actorId &&
          isDeepStrictEqual(receipt.intent, intent)
        ) {
          const candidate = await readStagedRecipeDecisionCandidate(await within(tx), candidateId);
          const rejection = matchRecipeRejectionReceipt(candidate, receipt);
          if (rejection) return { status: "rejected" as const, auditId: rejection.auditId };
        }
        return { status: "blocked" as const, reason: "decisionConflict" as const };
      }

      const match = await lockRecipeReviewInput(tx, { id: captureId, actorId }, "decision");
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
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}
