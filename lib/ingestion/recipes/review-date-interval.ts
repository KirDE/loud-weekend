import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { publishReviewedDateInterval } from "../../catalog/publication.ts";
import { dateReviewDecision, dateReviewIntent, type dateReviewKey } from "./review-date-plan.ts";
import { readDateReviewApproval } from "./review-date-receipt.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  dateApprovalAction,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

type Intent = z.infer<typeof dateReviewIntent>;
type ReviewKey = z.infer<typeof dateReviewKey> & { candidateId: string; actorId: string };
const transaction = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };
const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });

async function lockDateReview(tx: Prisma.TransactionClient, key: ReviewKey) {
  const match = await lockCompletedRecipeCandidate(tx, { ...key, profile: "dates" });
  if (match.status !== "applicationMatch") return match;
  const plan = match.datePlan;
  if (match.baseline.version !== 4 || !plan || plan.changes.length === 0)
    return blocked("dateAcquisitionUnproven");
  const { attempt, completedAt } = match;
  if (!completedAt || completedAt < plan.observation.observedAt || match.checkedAt < completedAt)
    return blocked("dateAcquisitionUnproven");
  const intent = dateReviewDecision(
    key,
    {
      sourceId: attempt.sourceId,
      attemptPinId: attempt.id,
      generation: attempt.generation,
      completedAt,
    },
    match.baseline,
    plan,
  );
  return { status: "ready" as const, completedAt, match, plan, intent };
}

export function inspectDateIntervalReview(db: PrismaClient, key: ReviewKey) {
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, key.actorId);
    const previous = await readDateReviewApproval(tx, key.candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.intent.captureId !== key.captureId ||
        previous.intent.manifestSha256 !== key.manifestSha256
      )
        return blocked("decisionConflict");
      const {
        actorId: _actorId,
        attemptPinId: _pin,
        programSha256: _program,
        ...receipt
      } = previous;
      return receipt;
    }
    const result = await lockDateReview(tx, key);
    if (result.status !== "ready") return result;
    const {
      intent,
      plan: { changes, observation, requiresDateCorrection },
    } = result;
    return { status: "ready" as const, intent, changes, observation, requiresDateCorrection };
  }, transaction);
}

export function approveDateIntervalReview(
  db: PrismaClient,
  input: { actorId: string; candidateId: string; intent: Intent; confirmDateCorrection: boolean },
) {
  const { actorId, candidateId, confirmDateCorrection } = input;
  const intent = dateReviewIntent.parse(input.intent);
  const key = {
    actorId,
    candidateId,
    captureId: intent.captureId,
    manifestSha256: intent.manifestSha256,
  };
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    const previous = await readDateReviewApproval(tx, candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.actorId !== actorId ||
        previous.confirmedDateCorrection !== confirmDateCorrection ||
        !isDeepStrictEqual(previous.intent, intent)
      )
        return blocked("decisionConflict");
      return {
        status: "approved" as const,
        auditId: previous.auditId,
        publicationId: previous.publicationId,
      };
    }
    const locked = await lockDateReview(tx, key);
    if (locked.status !== "ready") return locked;
    const { match, plan, completedAt } = locked;
    if (!isDeepStrictEqual(locked.intent, intent)) return blocked("intentMismatch");
    if (plan.requiresDateCorrection !== confirmDateCorrection)
      return blocked(
        plan.requiresDateCorrection ? "dateCorrectionConfirmationRequired" : "intentMismatch",
      );

    const { changes, observation } = plan;
    const applied = await publishReviewedDateInterval(tx, {
      sourceId: recipeReviewPublicationKey(candidateId),
      editionId: match.attempt.editionId,
      festivalSlug: match.festivalSlug,
      editionYear: match.baseline.year,
      changes,
      observedAt: observation.observedAt,
      reviewedAt: match.checkedAt,
      evidence: { intent, changes, observation, confirmedDateCorrection: confirmDateCorrection },
    });
    if (applied.status === "blocked") return blocked("dateFreshnessStale");
    if (applied.status !== "published") throw new Error("Missing reviewed date publication");
    return recordRecipeApproval(tx, {
      actorId,
      candidateId,
      checkedAt: match.checkedAt,
      publicationId: applied.publicationId,
      action: dateApprovalAction,
      metadata: {
        intent,
        attemptPinId: match.attempt.id,
        completedAt,
        confirmedDateCorrection: confirmDateCorrection,
      },
    });
  }, transaction);
}
