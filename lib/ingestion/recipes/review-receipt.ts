import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { captureTimestamp } from "./capture.ts";
import { MAX_FIELD_VALUES } from "./schema.ts";

export const rejectionAction = "ingestion.recipe.reject";
export const supersessionAction = "ingestion.recipe.supersede";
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
      sourceYear: true,
      festivalSlug: true,
      attempt: {
        select: {
          run: { select: { trigger: true } },
          endedAt: true,
          requestedUrl: true,
          recipeCapture: {
            select: {
              id: true,
              pinId: true,
              manifestSha256: true,
              sourceId: true,
              draft: { select: { editionId: true } },
              pin: { select: { revision: true, generation: true } },
            },
          },
        },
      },
    },
  });
}

type StagedCandidate = Awaited<ReturnType<typeof readStagedRecipeDecisionCandidate>>;

export function recipeCandidateLineage(candidate: StagedCandidate) {
  const capture = candidate?.attempt.recipeCapture;
  if (!capture?.pin || !capture.pinId) return null;
  return {
    captureId: capture.id,
    manifestSha256: capture.manifestSha256,
    attemptPinId: capture.pinId,
    sourceId: capture.sourceId,
    editionId: capture.draft.editionId,
    revision: capture.pin.revision,
    generation: capture.pin.generation,
  };
}

export async function matchesRecipeStagingAudit(
  tx: Prisma.TransactionClient,
  candidateId: string,
  {
    captureId,
    manifestSha256,
    attemptPinId,
  }: {
    captureId: string;
    manifestSha256: string;
    attemptPinId: string;
  },
  workerLabel?: string,
) {
  const [audit, duplicate] = await tx.adminAuditEntry.findMany({
    where: { action: "ingestion.recipe.stage", target: candidateId },
    select: { metadata: true, actorId: true, actorLabel: true },
    take: 2,
  });
  return (
    !duplicate &&
    (!workerLabel || (audit?.actorId === null && audit.actorLabel === workerLabel)) &&
    isDeepStrictEqual(audit?.metadata, { captureId, manifestSha256, attemptPinId })
  );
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
export const lineupApprovalAction = "ingestion.recipe.approve-lineup";
export const linkedAdmissionApprovalAction = "ingestion.recipe.approve-linked-admission";
export const dateApprovalAction = "ingestion.recipe.approve-dates";
export const programCandidateApprovalAction = "ingestion.recipe.approve-candidate";
const approvalEvidence = {
  captureId: z.string().min(1),
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
};
const boundedId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const ordinal = z.int().min(1).max(2147483647);
const supersessionLineage = z.strictObject({
  captureId: boundedId,
  manifestSha256: approvalEvidence.manifestSha256,
  attemptPinId: z.uuidv4(),
  sourceId: boundedId,
  editionId: boundedId,
  revision: ordinal,
  generation: ordinal,
});
export const recipeSupersessionIntent = supersessionLineage.extend({
  expectedGeneration: ordinal,
  reason: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((value) => !/\p{Cc}/u.test(value)),
});
const supersessionMetadata = z.strictObject({
  version: z.literal(1),
  intent: recipeSupersessionIntent,
  reviewedAt: captureTimestamp,
});

export async function readRecipeSupersession(
  tx: Prisma.TransactionClient,
  candidateId: string,
  candidate: StagedCandidate,
) {
  const [audit, duplicate] = await tx.adminAuditEntry.findMany({
    where: { action: supersessionAction, target: candidateId },
    select: { id: true, actorId: true, metadata: true },
    take: 2,
  });
  if (!audit) return { status: "missing" as const };
  const metadata = supersessionMetadata.safeParse(audit.metadata);
  const lineage = recipeCandidateLineage(candidate);
  if (
    duplicate ||
    !audit.actorId ||
    !metadata.success ||
    !lineage ||
    !candidate ||
    candidate.reviewState !== "SUPERSEDED" ||
    candidate.publishable ||
    candidate.publishedAt ||
    candidate.reviewActor !== audit.actorId ||
    candidate.reviewedAt?.toISOString() !== metadata.data.reviewedAt
  ) {
    return { status: "invalid" as const };
  }
  const { intent, reviewedAt } = metadata.data;
  const { expectedGeneration, reason, ...retainedLineage } = intent;
  if (
    expectedGeneration <= lineage.generation ||
    !isDeepStrictEqual(lineage, retainedLineage) ||
    !(await matchesRecipeStagingAudit(tx, candidateId, lineage))
  )
    return { status: "invalid" as const };
  return {
    status: "superseded" as const,
    actorId: audit.actorId,
    intent,
    receipt: {
      auditId: audit.id,
      reason,
      reviewedAt,
      generation: lineage.generation,
      expectedGeneration,
    },
  };
}

const organizerApprovalIntent = z.strictObject({
  ...approvalEvidence,
  name: z.string().min(1).max(150),
});
const linkedAdmissionApprovalIntent = z.strictObject({
  ...approvalEvidence,
  decisionSha256: approvalEvidence.manifestSha256,
});

const artistId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const lineupDecisionIntent = z.strictObject({
  ...approvalEvidence,
  artists: z
    .array(
      z.strictObject({
        billingText: z.string().min(1).max(500),
        artistId,
        identitySha256: approvalEvidence.manifestSha256.nullable(),
      }),
    )
    .min(1)
    .max(MAX_FIELD_VALUES),
});
export const lineupIdentitySelection = z.array(artistId).min(1).max(MAX_FIELD_VALUES);

const approvalMetadata = z.object({
  version: z.literal(1),
  attemptPinId: z.string().min(1),
  intent: z.union([organizerApprovalIntent, lineupDecisionIntent, linkedAdmissionApprovalIntent]),
  /** The evidence of an organizer receipt and the field changes of a linked admission receipt. */
  organizer: z.looseObject({ sourceUrl: z.string() }).optional(),
  changes: z.array(z.looseObject({ field: z.string() })).optional(),
  publicationId: z.string().min(1).nullable(),
  reviewedAt: z.iso.datetime(),
});

/** What an approval receipt decided: its action and the catalogue fields it published. */
function approvedFields({ intent, changes }: z.infer<typeof approvalMetadata>) {
  if ("name" in intent) return { action: organizerApprovalAction, fields: ["organizer"] };
  if ("artists" in intent) return { action: lineupApprovalAction, fields: ["lineup"] };
  return {
    action: linkedAdmissionApprovalAction,
    fields: (changes ?? []).map(({ field }) => field),
  };
}

export const recipeReviewPublicationKey = (candidateId: string) => `recipe-review:${candidateId}`;

/** The first reviewed addition to a complete record also publishes its changed completeness. */
export function matchesRosterFields(published: string[], roster: string[]) {
  return (
    isDeepStrictEqual(published, roster) ||
    isDeepStrictEqual(published, [...roster, "completeness"])
  );
}

export async function readRecipeApproval(tx: Prisma.TransactionClient, candidateId: string) {
  const [receipt, duplicate] = await tx.adminAuditEntry.findMany({
    where: {
      action: {
        in: [organizerApprovalAction, lineupApprovalAction, linkedAdmissionApprovalAction],
      },
      target: candidateId,
    },
    select: { id: true, action: true, actorId: true, metadata: true },
    take: 2,
  });
  if (!receipt) return { status: "missing" as const };
  const decoded = approvalMetadata.safeParse(receipt.metadata);
  if (!decoded.success || duplicate || !receipt.actorId) return { status: "invalid" as const };

  const { intent, attemptPinId, publicationId, reviewedAt, organizer, changes } = decoded.data;
  const { action, fields } = approvedFields(decoded.data);
  if (receipt.action !== action) return { status: "invalid" as const };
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
  const matchesFields = action === lineupApprovalAction ? matchesRosterFields : isDeepStrictEqual;
  if (
    (publication?.id ?? null) !== publicationId ||
    (publication &&
      (publication.source !== "INGESTION" || !matchesFields(publication.fields, fields)))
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
    ...(organizer && { organizerEvidence: organizer }),
    ...(changes && { changes }),
  };
}

/** Terminal decision and its receipt must share the publication transaction. */
export async function recordRecipeApproval(
  tx: Prisma.TransactionClient,
  input: {
    candidateId: string;
    actorId: string;
    checkedAt: string;
    publicationId: string | null;
    action:
      | typeof lineupApprovalAction
      | typeof dateApprovalAction
      | typeof programCandidateApprovalAction;
    metadata: Prisma.InputJsonObject;
  },
) {
  const { candidateId, actorId, checkedAt, publicationId, action, metadata } = input;
  const reviewedAt = new Date(checkedAt);
  const reviewState = publicationId ? "PUBLISHED" : "APPROVED";
  await tx.ingestionCandidate.update({
    where: { id: candidateId },
    data: {
      reviewState,
      reviewActor: actorId,
      reviewedAt,
      publishedAt: publicationId ? reviewedAt : null,
    },
  });
  const audit = await tx.adminAuditEntry.create({
    data: {
      actorId,
      actorLabel: "administrator",
      action,
      target: candidateId,
      beforeValue: { reviewState: "PENDING" },
      afterValue: { reviewState, publicationId },
      metadata: { ...metadata, version: 1, publicationId, reviewedAt: checkedAt },
    },
    select: { id: true },
  });
  return { status: "approved" as const, auditId: audit.id, publicationId };
}
