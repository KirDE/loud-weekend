import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { captureTimestamp } from "./capture.ts";
import { dateReviewIntent } from "./review-date-plan.ts";
import {
  matchesRecipeStagingAudit,
  programCandidateApprovalAction,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
  recipeReviewPublicationKey,
} from "./review-receipt.ts";

const receipt = z.strictObject({
  version: z.literal(1),
  intent: dateReviewIntent,
  attemptPinId: z.uuidv4(),
  publicationId: z.string().min(1),
  reviewedAt: captureTimestamp,
  completedAt: captureTimestamp,
  eventId: z.hash("sha256").optional(),
});

export async function readProgramCandidateApproval(
  tx: Prisma.TransactionClient,
  candidateId: string,
) {
  const [audit, duplicate] = await tx.adminAuditEntry.findMany({
    where: { action: programCandidateApprovalAction, target: candidateId },
    select: { id: true, actorId: true, actorLabel: true, metadata: true },
    take: 2,
  });
  if (!audit) return { status: "missing" as const };
  const parsed = receipt.safeParse(audit.metadata);
  const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
  const lineage = recipeCandidateLineage(candidate);
  if (
    !parsed.success ||
    duplicate ||
    !candidate ||
    !lineage ||
    !audit.actorId ||
    audit.actorLabel !== "administrator" ||
    candidate.reviewState !== "PUBLISHED" ||
    candidate.publishable ||
    candidate.reviewActor !== audit.actorId ||
    candidate.reviewedAt?.toISOString() !== parsed.data.reviewedAt ||
    candidate.publishedAt?.toISOString() !== parsed.data.reviewedAt ||
    candidate.attempt.endedAt.toISOString() > parsed.data.completedAt ||
    parsed.data.completedAt > parsed.data.reviewedAt ||
    lineage.captureId !== parsed.data.intent.captureId ||
    lineage.manifestSha256 !== parsed.data.intent.manifestSha256 ||
    lineage.attemptPinId !== parsed.data.attemptPinId ||
    !(await matchesRecipeStagingAudit(tx, candidateId, lineage))
  )
    return { status: "invalid" as const };
  const publication = await tx.catalogPublication.findUnique({
    where: { sourceId: recipeReviewPublicationKey(candidateId) },
    select: { id: true, source: true },
  });
  if (publication?.id !== parsed.data.publicationId || publication.source !== "INGESTION")
    return { status: "invalid" as const };
  return {
    status: "approved" as const,
    auditId: audit.id,
    actorId: audit.actorId,
    intent: parsed.data.intent,
    reviewedAt: parsed.data.reviewedAt,
    completedAt: parsed.data.completedAt,
    attemptPinId: parsed.data.attemptPinId,
    ...(parsed.data.eventId && { eventId: parsed.data.eventId }),
    publicationId: publication.id,
  };
}
