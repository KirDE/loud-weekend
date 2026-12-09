import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { publishReviewedLinkedAdmission } from "../../catalog/publication.ts";
import {
  linkedAdmissionIntent,
  projectLinkedAdmissionPlan,
} from "./review-linked-admission-plan.ts";
import { readLinkedAdmissionApproval } from "./review-linked-admission-receipt.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  linkedAdmissionApprovalAction,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

export const linkedAdmissionKey = linkedAdmissionIntent.omit({ decisionSha256: true });
type Intent = z.infer<typeof linkedAdmissionIntent>;
type ReviewKey = z.infer<typeof linkedAdmissionKey> & { candidateId: string; actorId: string };
const transaction = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };
const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });
const decisionConflict = blocked("decisionConflict");

async function lockLinkedAdmissionPlan(tx: Prisma.TransactionClient, key: ReviewKey) {
  const match = await lockCompletedRecipeCandidate(tx, { ...key, profile: "linkedAdmission" });
  if (match.status !== "applicationMatch")
    return { status: "blocked" as const, reason: match.reason };
  if (match.baseline.version !== 4 || !match.admissionObservation)
    return blocked("admissionEvidenceUnproven");
  const plan = projectLinkedAdmissionPlan({
    ...key,
    sourceId: match.attempt.sourceId,
    attemptPinId: match.attempt.id,
    generation: match.attempt.generation,
    baseline: match.baseline,
    observation: match.admissionObservation,
    preview: match.preview,
  });
  return plan.status === "planned" ? { status: "matched" as const, match, plan } : plan;
}

/** Show a bounded plan, or reconcile the original decision after selection or body expiry. */
export function inspectLinkedAdmissionReview(db: PrismaClient, key: ReviewKey) {
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, key.actorId);
    const previous = await readLinkedAdmissionApproval(tx, key.candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.intent.captureId !== key.captureId ||
        previous.intent.manifestSha256 !== key.manifestSha256
      )
        return decisionConflict;
      const { actorId: _actorId, ...receipt } = previous;
      return receipt;
    }
    const locked = await lockLinkedAdmissionPlan(tx, key);
    if (locked.status !== "matched") return locked;
    return locked.plan;
  }, transaction);
}

/** Decide the exact server plan in the existing completed-candidate transaction. */
export function approveLinkedAdmissionReview(
  db: PrismaClient,
  input: {
    actorId: string;
    candidateId: string;
    intent: Intent;
    confirmDateCorrection: boolean;
  },
) {
  const { actorId, candidateId, confirmDateCorrection } = input;
  const intent = linkedAdmissionIntent.parse(input.intent);
  const key = {
    actorId,
    candidateId,
    captureId: intent.captureId,
    manifestSha256: intent.manifestSha256,
  };
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    const previous = await readLinkedAdmissionApproval(tx, candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.actorId !== actorId ||
        previous.confirmedDateCorrection !== confirmDateCorrection ||
        !isDeepStrictEqual(previous.intent, intent)
      )
        return decisionConflict;
      return {
        status: "approved" as const,
        auditId: previous.auditId,
        publicationId: previous.publicationId,
      };
    }
    const locked = await lockLinkedAdmissionPlan(tx, key);
    if (locked.status !== "matched") return locked;
    const { match, plan } = locked;
    if (!isDeepStrictEqual(plan.intent, intent)) return blocked("intentMismatch");
    if (plan.requiresDateCorrection !== confirmDateCorrection)
      return blocked(
        plan.requiresDateCorrection ? "dateCorrectionConfirmationRequired" : "intentMismatch",
      );
    const { changes, observation } = plan;
    const evidence = {
      intent,
      observation,
      changes,
      confirmedDateCorrection: confirmDateCorrection,
    };
    const applied = await publishReviewedLinkedAdmission(tx, {
      sourceId: recipeReviewPublicationKey(candidateId),
      editionId: plan.editionId,
      festivalSlug: match.festivalSlug,
      editionYear: plan.editionYear,
      changes,
      observedAt: plan.observedAt,
      observedStock: observation.child?.stock,
      reviewedAt: match.checkedAt,
      evidence,
    });
    if (applied.status === "blocked") return applied;
    return recordRecipeApproval(tx, {
      actorId,
      candidateId,
      checkedAt: match.checkedAt,
      publicationId: applied.status === "published" ? applied.publicationId : null,
      action: linkedAdmissionApprovalAction,
      metadata: {
        intent,
        attemptPinId: match.attempt.id,
        changes,
        confirmedDateCorrection: confirmDateCorrection,
      },
    });
  }, transaction);
}
