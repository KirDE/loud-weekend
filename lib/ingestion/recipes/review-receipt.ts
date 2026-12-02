import type { Prisma } from "@prisma/client";
import { z } from "zod";

export const rejectionAction = "ingestion.recipe.reject";
export const recipeRejectionReason = z.enum([
  "insufficientEvidence",
  "conflictingEvidence",
  "outOfScope",
]);

const rejectionMetadata = z.object({
  version: z.literal(1),
  attemptPinId: z.string().min(1),
  intent: z.strictObject({
    captureId: z.string().min(1),
    manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
    reason: recipeRejectionReason,
  }),
});

export async function readRecipeRejectionReceipt(
  tx: Prisma.TransactionClient,
  candidateId: string,
) {
  const receipt = await tx.adminAuditEntry.findFirst({
    where: { action: rejectionAction, target: candidateId },
    select: { id: true, actorId: true, metadata: true },
  });
  if (!receipt) return { status: "missing" as const };
  const decoded = rejectionMetadata.safeParse(receipt.metadata);
  if (!decoded.success || !receipt.actorId) return { status: "invalid" as const };
  return {
    status: "recorded" as const,
    id: receipt.id,
    actorId: receipt.actorId,
    attemptPinId: decoded.data.attemptPinId,
    intent: decoded.data.intent,
  };
}
