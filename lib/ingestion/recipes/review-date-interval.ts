import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { publishReviewedDateInterval } from "../../catalog/publication.ts";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { readDateReviewEvent, type DateReviewEvent } from "./import-event.ts";
import { dateReviewDecision, dateReviewIntent, type dateReviewKey } from "./review-date-plan.ts";
import { readDateReviewApproval } from "./review-date-receipt.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  dateApprovalAction,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";
import { within } from "../../transaction-bridge.ts";

type Intent = z.infer<typeof dateReviewIntent>;
type ReviewKey = z.infer<typeof dateReviewKey> & { candidateId: string; actorId: string };
const transaction = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  timeout: PROGRAM_TRANSACTION_MS,
};
const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });
const receiptSource = (eventId: string | undefined) =>
  eventId ? ("dateEvent" as const) : ("administrator" as const);

function matchesDateEventKey(key: ReviewKey, event: DateReviewEvent) {
  return (
    key.candidateId === event.candidateId &&
    key.captureId === event.captureId &&
    key.manifestSha256 === event.manifestSha256
  );
}

function matchesDateEvent(
  event: DateReviewEvent,
  eventCompletedAt: string,
  locked: Extract<Awaited<ReturnType<typeof lockDateReview>>, { status: "ready" }>,
) {
  const { attempt } = locked.match;
  return (
    event.attemptId === attempt.id &&
    event.sourceId === attempt.sourceId &&
    event.editionId === attempt.editionId &&
    event.generation === attempt.generation &&
    eventCompletedAt === locked.completedAt
  );
}

async function lockDateReview(tx: Prisma.TransactionClient, key: ReviewKey) {
  const match = await lockCompletedRecipeCandidate(await within(tx), { ...key, profile: "dates" });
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

export async function inspectDateIntervalReview(
  db: PrismaClient,
  key: ReviewKey,
  event?: DateReviewEvent,
) {
  if (event && (key.actorId !== OPERATOR_ID || !matchesDateEventKey(key, event)))
    return blocked("eventMismatch");
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(await within(tx), key.actorId);
    const eventCompletedAt = event && (await readDateReviewEvent(await within(tx), event));
    if (event && !eventCompletedAt) return blocked("eventMismatch");
    const previous = await readDateReviewApproval(await within(tx), key.candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.intent.captureId !== key.captureId ||
        previous.intent.manifestSha256 !== key.manifestSha256 ||
        (event &&
          (previous.attemptPinId !== event.attemptId ||
            previous.completedAt !== eventCompletedAt ||
            (previous.eventId && previous.eventId !== event.eventId)))
      )
        return blocked("decisionConflict");
      const {
        actorId: _actorId,
        attemptPinId: _pin,
        programSha256: _program,
        eventId,
        ...receipt
      } = previous;
      return { ...receipt, ...(event && { decisionSource: receiptSource(eventId) }) };
    }
    const result = await lockDateReview(tx, key);
    if (result.status !== "ready") return result;
    const {
      intent,
      plan: { changes, observation, requiresDateCorrection },
    } = result;
    if (event) {
      if (!eventCompletedAt || !matchesDateEvent(event, eventCompletedAt, result))
        return blocked("eventMismatch");
      const { dateWitnesses } = result.match;
      if (!dateWitnesses || dateWitnesses.length < 2) return blocked("dateAcquisitionUnproven");
      return {
        status: "ready" as const,
        binding: {
          editionId: result.match.attempt.editionId,
          editionYear: result.match.baseline.year,
          festivalSlug: result.match.festivalSlug,
          revision: result.match.attempt.revision,
          generation: result.match.attempt.generation,
        },
        before: {
          startDate: result.match.baseline.startDate,
          endDate: result.match.baseline.endDate,
        },
        intent,
        observation,
        witnesses: dateWitnesses,
        changes,
        requiresDateCorrection,
      };
    }
    return { status: "ready" as const, intent, changes, observation, requiresDateCorrection };
  }, transaction);
}

export async function approveDateIntervalReview(
  db: PrismaClient,
  input: {
    actorId: string;
    candidateId: string;
    intent: Intent;
    confirmDateCorrection: boolean;
    event?: DateReviewEvent;
  },
) {
  const { actorId, candidateId, confirmDateCorrection, event } = input;
  const intent = dateReviewIntent.parse(input.intent);
  const key = {
    actorId,
    candidateId,
    captureId: intent.captureId,
    manifestSha256: intent.manifestSha256,
  };
  if (event && (actorId !== OPERATOR_ID || !matchesDateEventKey(key, event)))
    return blocked("eventMismatch");
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(await within(tx), actorId);
    const eventCompletedAt = event && (await readDateReviewEvent(await within(tx), event));
    if (event && !eventCompletedAt) return blocked("eventMismatch");
    const previous = await readDateReviewApproval(await within(tx), candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.actorId !== actorId ||
        previous.confirmedDateCorrection !== confirmDateCorrection ||
        !isDeepStrictEqual(previous.intent, intent) ||
        (event &&
          (previous.attemptPinId !== event.attemptId ||
            previous.completedAt !== eventCompletedAt ||
            (previous.eventId && previous.eventId !== event.eventId)))
      )
        return blocked("decisionConflict");
      return {
        status: "approved" as const,
        auditId: previous.auditId,
        publicationId: previous.publicationId,
        ...(event && { decisionSource: receiptSource(previous.eventId) }),
      };
    }
    const locked = await lockDateReview(tx, key);
    if (locked.status !== "ready") return locked;
    if (event && (!eventCompletedAt || !matchesDateEvent(event, eventCompletedAt, locked)))
      return blocked("eventMismatch");
    const { match, plan, completedAt } = locked;
    if (!isDeepStrictEqual(locked.intent, intent)) return blocked("intentMismatch");
    if (plan.requiresDateCorrection !== confirmDateCorrection)
      return blocked(
        plan.requiresDateCorrection ? "dateCorrectionConfirmationRequired" : "intentMismatch",
      );

    const { changes, observation } = plan;
    const applied = await publishReviewedDateInterval(await within(tx), {
      sourceId: recipeReviewPublicationKey(candidateId),
      editionId: match.attempt.editionId,
      festivalSlug: match.festivalSlug,
      editionYear: match.baseline.year,
      changes,
      observedAt: observation.observedAt,
      reviewedAt: match.checkedAt,
      evidence: { intent, changes, observation, confirmedDateCorrection: confirmDateCorrection },
    });
    if (applied.status === "blocked") return applied;
    if (applied.status !== "published") throw new Error("Missing reviewed date publication");
    const receipt = await recordRecipeApproval(await within(tx), {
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
        ...(event && { eventId: event.eventId }),
      },
    });
    return event ? { ...receipt, decisionSource: receiptSource(event.eventId) } : receipt;
  }, transaction);
}
