import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { captureTimestamp } from "./capture.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import { decodeRecipeCatalogueContext } from "./catalogue-context.ts";
import {
  admissionDateCorrection,
  linkedAdmissionChanges,
  linkedAdmissionDecisionDigest,
  linkedAdmissionIntent,
} from "./review-linked-admission-plan.ts";
import {
  linkedAdmissionApprovalAction,
  matchesRecipeStagingAudit,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
  recipeReviewPublicationKey,
} from "./review-receipt.ts";
import { readSealedRecipeManifest, readSealedRecipePair } from "./sealed-replay.ts";

const admissionEventStamp = z.strictObject({
  eventId: z.string().regex(/^[0-9a-f]{64}$/),
  completedAt: captureTimestamp,
});
export type AdmissionEventStamp = z.infer<typeof admissionEventStamp>;

const linkedAdmissionReceipt = z.strictObject({
  version: z.literal(1),
  intent: linkedAdmissionIntent,
  attemptPinId: z.uuidv4(),
  confirmedDateCorrection: z.boolean(),
  changes: linkedAdmissionChanges,
  reviewedAt: captureTimestamp,
  publicationId: z.string().min(1).nullable(),
  admissionEvent: admissionEventStamp.optional(),
});

/** Recover an immutable terminal decision with its sealed lineage after capture body expiry. */
export async function readLinkedAdmissionApproval(
  tx: Prisma.TransactionClient,
  candidateId: string,
) {
  const [audit, duplicate] = await tx.adminAuditEntry.findMany({
    where: { action: linkedAdmissionApprovalAction, target: candidateId },
    select: { id: true, actorId: true, metadata: true },
    take: 2,
  });
  if (!audit) return { status: "missing" as const };
  const invalid = { status: "invalid" as const };
  const receipt = linkedAdmissionReceipt.safeParse(audit.metadata);
  if (duplicate || !receipt.success || !audit.actorId) return invalid;
  const {
    intent,
    attemptPinId,
    confirmedDateCorrection,
    changes,
    reviewedAt,
    publicationId,
    admissionEvent,
  } = receipt.data;
  const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
  const lineage = recipeCandidateLineage(candidate);
  if (
    !candidate ||
    !lineage ||
    candidate.publishable ||
    changes.length > 0 !== Boolean(publicationId) ||
    candidate.reviewState !== (publicationId ? "PUBLISHED" : "APPROVED") ||
    (candidate.publishedAt?.toISOString() ?? null) !== (publicationId ? reviewedAt : null) ||
    candidate.reviewedAt?.toISOString() !== reviewedAt ||
    candidate.reviewActor !== audit.actorId ||
    (admissionEvent &&
      (audit.actorId !== OPERATOR_ID ||
        confirmedDateCorrection ||
        admissionEvent.completedAt > reviewedAt)) ||
    lineage.captureId !== intent.captureId ||
    lineage.manifestSha256 !== intent.manifestSha256 ||
    lineage.attemptPinId !== attemptPinId ||
    !(await matchesRecipeStagingAudit(tx, candidateId, lineage))
  )
    return invalid;

  const capture = await tx.importerRecipeCaptureRun.findUnique({
    where: { id: intent.captureId },
    select: {
      manifest: true,
      recordedBy: true,
      draft: { select: { binding: true, recipe: true } },
      pin: { select: { catalogueContext: true } },
    },
  });
  if (!capture?.pin?.catalogueContext || capture.recordedBy !== RECIPE_WORKER_LABEL) return invalid;
  const manifest = readSealedRecipeManifest(capture.manifest, intent.manifestSha256);
  if (
    manifest?.version !== 2 ||
    !manifest.linkedAdmission?.homepage ||
    !manifest.linkedAdmission.link
  )
    return invalid;
  const observation = manifest.linkedAdmission;
  const pair = readSealedRecipePair(
    capture.draft.binding,
    capture.draft.recipe,
    manifest.pairSha256,
  );
  const baseline = decodeRecipeCatalogueContext(capture.pin.catalogueContext, lineage.editionId);
  if (
    !pair?.recipe.linkedAdmission ||
    baseline?.version !== 4 ||
    baseline.year !== candidate.sourceYear ||
    confirmedDateCorrection !==
      admissionDateCorrection(baseline, manifest.linkedAdmission.homepage) ||
    linkedAdmissionDecisionDigest({
      candidateId,
      sourceId: lineage.sourceId,
      attemptPinId,
      generation: lineage.generation,
      baseline,
      observation,
      changes,
    }) !== intent.decisionSha256
  )
    return invalid;

  const publication = await tx.catalogPublication.findUnique({
    where: { sourceId: recipeReviewPublicationKey(candidateId) },
    select: { id: true, source: true, fields: true, evidence: true, editionYear: true },
  });
  if (
    (publication?.id ?? null) !== publicationId ||
    (publication &&
      (publication.source !== "INGESTION" ||
        publication.editionYear !== baseline.year ||
        !isDeepStrictEqual(
          publication.fields,
          changes.map(({ field }) => field),
        ) ||
        !isDeepStrictEqual(publication.evidence, {
          intent,
          observation,
          changes,
          confirmedDateCorrection,
        })))
  )
    return invalid;
  return {
    status: "approved" as const,
    actorId: audit.actorId,
    auditId: audit.id,
    publicationId,
    reviewedAt,
    intent,
    confirmedDateCorrection,
    observation,
    changes,
    ...(admissionEvent && { admissionEvent }),
  };
}
