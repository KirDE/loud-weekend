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

export function readStagedRecipeDecisionCandidate(
  tx: Prisma.TransactionClient,
  candidateId: string,
) {
  return tx.ingestionCandidate.findUnique({
    where: { id: candidateId, attempt: { recipeCaptureId: { not: null }, status: "REVIEW" } },
    select: {
      reviewState: true,
      publishable: true,
      publishedAt: true,
      reviewActor: true,
      reviewedAt: true,
      attempt: {
        select: { recipeCapture: { select: { id: true, pinId: true, manifestSha256: true } } },
      },
    },
  });
}

export function matchRecipeRejectionReceipt(
  candidate: Awaited<ReturnType<typeof readStagedRecipeDecisionCandidate>>,
  receipt: Awaited<ReturnType<typeof readRecipeRejectionReceipt>>,
) {
  const capture = candidate?.attempt.recipeCapture;
  if (
    !candidate ||
    !capture ||
    candidate.reviewState !== "REJECTED" ||
    candidate.publishable ||
    candidate.publishedAt ||
    !candidate.reviewedAt ||
    receipt.status !== "recorded" ||
    candidate.reviewActor !== receipt.actorId ||
    capture.pinId !== receipt.attemptPinId ||
    capture.id !== receipt.intent.captureId ||
    capture.manifestSha256 !== receipt.intent.manifestSha256
  ) {
    return null;
  }
  return {
    auditId: receipt.id,
    reason: receipt.intent.reason,
    reviewedAt: candidate.reviewedAt.toISOString(),
  };
}

export const organizerApprovalAction = "ingestion.recipe.approve-organizer";
export const organizerApprovalIntent = z.strictObject({
  captureId: z.string().min(1),
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  name: z.string().min(1).max(150),
});

const organizerApprovalMetadata = z.object({
  version: z.literal(1),
  attemptPinId: z.string().min(1),
  intent: organizerApprovalIntent,
  publicationId: z.string().min(1).nullable(),
  reviewedAt: z.iso.datetime(),
});

export const recipeReviewPublicationKey = (candidateId: string) => `recipe-review:${candidateId}`;

export async function readRecipeOrganizerApproval(
  tx: Prisma.TransactionClient,
  candidateId: string,
) {
  const [receipt, duplicate] = await tx.adminAuditEntry.findMany({
    where: { action: organizerApprovalAction, target: candidateId },
    select: { id: true, actorId: true, metadata: true },
    take: 2,
  });
  if (!receipt) return { status: "missing" as const };
  const decoded = organizerApprovalMetadata.safeParse(receipt.metadata);
  if (!decoded.success || duplicate || !receipt.actorId) return { status: "invalid" as const };

  const { intent, attemptPinId, publicationId, reviewedAt } = decoded.data;
  const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
  const capture = candidate?.attempt.recipeCapture;
  if (
    !candidate ||
    !capture ||
    candidate.publishable ||
    candidate.reviewState !== (publicationId ? "PUBLISHED" : "APPROVED") ||
    (candidate.publishedAt?.toISOString() ?? null) !== (publicationId ? reviewedAt : null) ||
    candidate.reviewedAt?.toISOString() !== reviewedAt ||
    candidate.reviewActor !== receipt.actorId ||
    capture.pinId !== attemptPinId ||
    capture.id !== intent.captureId ||
    capture.manifestSha256 !== intent.manifestSha256
  ) {
    return { status: "invalid" as const };
  }

  const publication = await tx.catalogPublication.findUnique({
    where: { sourceId: recipeReviewPublicationKey(candidateId) },
    select: { id: true, source: true, fields: true },
  });
  if (
    (publication?.id ?? null) !== publicationId ||
    (publication &&
      (publication.source !== "INGESTION" ||
        publication.fields.length !== 1 ||
        publication.fields[0] !== "organizer"))
  ) {
    return { status: "invalid" as const };
  }
  return {
    status: "approved" as const,
    actorId: receipt.actorId,
    intent,
    auditId: receipt.id,
    publicationId,
    reviewedAt,
  };
}
