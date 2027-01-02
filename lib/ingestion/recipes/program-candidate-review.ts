import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { publishReviewedProgramCandidate } from "../../catalog/publication.ts";
import { publicPage } from "../../public-page.ts";
import { jsonDigest } from "./json-digest.ts";
import { requiresProgramCandidateDateDecision } from "../types.ts";
import { candidateDatePayloadFits } from "../import-event-transport.mjs";
import { readProgramCandidateApproval } from "./program-candidate-receipt.ts";
import { planProgramCandidate } from "./program-candidate-plan.ts";
import { readProgramCandidateEvent, type ProgramCandidateReviewEvent } from "./import-event.ts";
import { dateReviewIntent, dateReviewKey } from "./review-date-plan.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  programCandidateApprovalAction,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";
import { within } from "../../transaction-bridge.ts";

type ReviewKey = z.infer<typeof dateReviewKey> & { candidateId: string; actorId: string };
type Intent = z.infer<typeof dateReviewIntent>;
const transaction = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  timeout: PROGRAM_TRANSACTION_MS,
};
const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });
function matchesCandidateEventKey(key: ReviewKey, event: ProgramCandidateReviewEvent) {
  return (
    event.decision === undefined &&
    key.actorId === OPERATOR_ID &&
    key.candidateId === event.candidateId &&
    key.captureId === event.captureId &&
    key.manifestSha256 === event.manifestSha256
  );
}

async function lockCandidateDecision(
  tx: Prisma.TransactionClient,
  key: ReviewKey,
  event?: ProgramCandidateReviewEvent,
) {
  const match = await lockCompletedRecipeCandidate(await within(tx), {
    ...key,
    profile: "candidate",
  });
  if (match.status !== "applicationMatch") return match;
  const { baseline, programCandidate, attempt, completedAt, entryUrl } = match;
  if (
    event &&
    (event.sourceId !== attempt.sourceId ||
      event.attemptId !== attempt.id ||
      event.editionId !== attempt.editionId ||
      event.generation !== attempt.generation ||
      (await readProgramCandidateEvent(await within(tx), event)) !== completedAt)
  )
    return blocked("eventMismatch");
  if (
    !programCandidate ||
    (baseline.version !== 4 && baseline.version !== 5) ||
    !completedAt ||
    programCandidate.fetchedAt > completedAt ||
    completedAt > match.checkedAt
  )
    return blocked("candidateDecisionUnproven");
  if (match.programReviewOnly || match.programCandidatePolicy)
    return blocked("candidateDecisionUnproven");
  const plan = await planProgramCandidate(
    await within(tx),
    baseline,
    programCandidate,
    false,
    undefined,
    match,
  );
  if (plan.status === "blocked") return plan;
  const { result } = plan;
  const correction = result.changes.filter(({ kind }) => kind === "date_changed");
  if (!requiresProgramCandidateDateDecision(result)) return blocked("candidateDecisionUnproven");
  if (
    match.programCompleteCandidate &&
    !candidateDatePayloadFits(result.candidate, result.changes, result.candidate.evidence)
  )
    return blocked("candidateDecisionUnproven");

  const proven = correction.flatMap(({ field }) => {
    const item = programCandidate.evidence.find((evidence) => evidence.field === field);
    return item?.excerpt && item.adapter === "recipe-program" ? [item] : [];
  });
  // The text of a data file stays private. Its note links the registered page, if visitors can read that one.
  const dateEvidence = proven.flatMap((item) => {
    const page = publicPage(item.sourceUrl);
    const url = page ?? publicPage(entryUrl);
    if (!url) return [];
    return [
      {
        field: item.field,
        checkedAt: new Date(item.observedAt),
        url,
        note: (page && item.excerpt) ?? "",
      },
    ];
  });
  const pending = await tx.ingestionCandidate.findUniqueOrThrow({
    where: { id: key.candidateId },
    select: {
      attemptId: true,
      normalized: true,
      attempt: { select: { run: { select: { sourceCommit: true } } } },
    },
  });
  if (
    proven.length !== correction.length ||
    jsonDigest(JSON.parse(JSON.stringify(pending.normalized))) !==
      jsonDigest(JSON.parse(JSON.stringify(result.candidate)))
  )
    return blocked("candidateDecisionUnproven");
  const fields = correction.map(({ field }) => field);
  const newer = await tx.editionProvenance.findFirst({
    where: {
      editionId: baseline.editionId,
      field: { in: fields },
      checkedAt: { gt: new Date(result.fetchedAt) },
    },
    select: { id: true },
  });
  if (newer) return blocked("dateFreshnessStale");

  const intent: Intent = {
    captureId: key.captureId,
    manifestSha256: key.manifestSha256,
    decisionSha256: jsonDigest({
      candidateId: key.candidateId,
      captureId: key.captureId,
      manifestSha256: key.manifestSha256,
      sourceId: attempt.sourceId,
      attemptPinId: attempt.id,
      generation: attempt.generation,
      completedAt,
      baseline,
      result,
    }),
  };
  return { status: "ready" as const, match, completedAt, pending, plan, intent, dateEvidence };
}

export async function inspectProgramCandidateReview(
  db: PrismaClient,
  key: ReviewKey,
  event?: ProgramCandidateReviewEvent,
) {
  if (event && !matchesCandidateEventKey(key, event)) return blocked("eventMismatch");
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(await within(tx), key.actorId);
    const eventCompletedAt = event && (await readProgramCandidateEvent(await within(tx), event));
    if (event && !eventCompletedAt) return blocked("eventMismatch");
    const previous = await readProgramCandidateApproval(await within(tx), key.candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.roster ||
        previous.editionFacts ||
        previous.intent.captureId !== key.captureId ||
        previous.intent.manifestSha256 !== key.manifestSha256 ||
        (event &&
          (previous.attemptPinId !== event.attemptId ||
            previous.completedAt !== eventCompletedAt ||
            (previous.eventId && previous.eventId !== event.eventId)))
      )
        return blocked("decisionConflict");
      const {
        actorId: _actor,
        eventId,
        completedAt: _completed,
        attemptPinId: _pin,
        ...approval
      } = previous;
      return {
        ...approval,
        ...(event && {
          decisionSource: eventId === event.eventId ? "candidateEvent" : "administrator",
        }),
      };
    }
    const result = await lockCandidateDecision(tx, key, event);
    if (result.status !== "ready") return result;
    return {
      status: "ready" as const,
      intent: result.intent,
      ...(event && {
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
        after: {
          startDate: result.plan.result.candidate.startDate,
          endDate: result.plan.result.candidate.endDate,
        },
      }),
      changes: result.plan.result.changes,
      evidence: result.plan.result.candidate.evidence,
      requiresDateCorrection: true,
    };
  }, transaction);
}

export async function approveProgramCandidateReview(
  db: PrismaClient,
  {
    actorId,
    candidateId,
    intent: raw,
    confirmDateCorrection,
    event,
  }: {
    actorId: string;
    candidateId: string;
    intent: Intent;
    confirmDateCorrection: boolean;
    event?: ProgramCandidateReviewEvent;
  },
) {
  const intent = dateReviewIntent.parse(raw);
  const key = { actorId, candidateId, ...intent };
  if (event && !matchesCandidateEventKey(key, event)) return blocked("eventMismatch");
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(await within(tx), actorId);
    const eventCompletedAt = event && (await readProgramCandidateEvent(await within(tx), event));
    if (event && !eventCompletedAt) return blocked("eventMismatch");
    const previous = await readProgramCandidateApproval(await within(tx), candidateId);
    if (previous.status !== "missing")
      return previous.status === "approved" &&
        previous.actorId === actorId &&
        !previous.roster &&
        !previous.editionFacts &&
        confirmDateCorrection &&
        isDeepStrictEqual(previous.intent, intent) &&
        (!event ||
          (previous.attemptPinId === event.attemptId &&
            previous.completedAt === eventCompletedAt &&
            (!previous.eventId || previous.eventId === event.eventId)))
        ? {
            status: "approved" as const,
            auditId: previous.auditId,
            publicationId: previous.publicationId,
            ...(event && {
              decisionSource:
                previous.eventId === event.eventId ? "candidateEvent" : "administrator",
            }),
          }
        : blocked("decisionConflict");
    const result = await lockCandidateDecision(tx, key, event);
    if (result.status !== "ready") return result;
    if (!isDeepStrictEqual(result.intent, intent)) return blocked("intentMismatch");
    if (!confirmDateCorrection) return blocked("dateCorrectionConfirmationRequired");
    const { match, pending, plan, dateEvidence, completedAt } = result;
    const publication = await publishReviewedProgramCandidate(await within(tx), {
      attemptId: pending.attemptId,
      captureId: match.captureId,
      editionId: match.attempt.editionId,
      result: plan.result,
      sourceCommit: pending.attempt.run.sourceCommit,
      notificationEvents: plan.notificationEvents,
      reviewedSourceId: recipeReviewPublicationKey(candidateId),
      sourceNote: dateEvidence,
    });
    if (!publication) throw new Error("Missing reviewed whole-candidate publication");
    const approval = await recordRecipeApproval(await within(tx), {
      actorId,
      candidateId,
      checkedAt: match.checkedAt,
      action: programCandidateApprovalAction,
      publicationId: publication.id,
      metadata: {
        intent,
        attemptPinId: match.attempt.id,
        completedAt,
        ...(event && { eventId: event.eventId }),
      },
    });
    return { ...approval, ...(event && { decisionSource: "candidateEvent" }) };
  }, transaction);
}
