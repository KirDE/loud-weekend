import type { Prisma } from "@prisma/client";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { editionFactDecision, isEditionFactDecision } from "../edition-facts.ts";
import { readProgramCandidateEvent, type ProgramCandidateReviewEvent } from "./import-event.ts";
import { readProgramCandidateApproval } from "./program-candidate-receipt.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import { within } from "../../transaction-bridge.ts";

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });
export const approvalSource = { decisionSource: "candidateEvent" } as const;

export async function lockProgramReviewEvent(
  tx: Prisma.TransactionClient,
  actorId: string,
  event: ProgramCandidateReviewEvent,
  decisionSha256?: string,
) {
  const factsEvent = isEditionFactDecision(event.decision);
  if (
    actorId !== OPERATOR_ID ||
    (!factsEvent && !["rosterAdditions", "pageRosterAdditions"].includes(event.decision ?? ""))
  )
    return blocked("eventMismatch");
  const { candidateId, captureId, manifestSha256 } = event;
  await lockRecipeReviewAdministrator(await within(tx), actorId);
  const completedAt = await readProgramCandidateEvent(await within(tx), event);
  if (!completedAt) return blocked("eventMismatch");
  const previous = await readProgramCandidateApproval(await within(tx), candidateId);
  if (previous.status !== "missing") {
    return previous.status === "approved" &&
      (factsEvent
        ? previous.editionFacts && editionFactDecision(previous.editionFacts) === event.decision
        : previous.roster) &&
      Boolean(previous.effects) === (event.decision === "pageRosterAdditions") &&
      previous.actorId === actorId &&
      previous.eventId === event.eventId &&
      previous.completedAt === completedAt &&
      previous.attemptPinId === event.attemptId &&
      previous.intent.captureId === captureId &&
      previous.intent.manifestSha256 === manifestSha256 &&
      (decisionSha256 === undefined || previous.intent.decisionSha256 === decisionSha256)
      ? {
          status: "approved" as const,
          auditId: previous.auditId,
          publicationId: previous.publicationId,
          ...approvalSource,
        }
      : blocked("decisionConflict");
  }

  return lockCompletedProgramEvent(tx, actorId, event, completedAt);
}

export async function lockCompletedProgramEvent(
  tx: Prisma.TransactionClient,
  actorId: string,
  event: ProgramCandidateReviewEvent,
  completedAt: string,
) {
  const { candidateId, captureId, manifestSha256 } = event;
  const match = await lockCompletedRecipeCandidate(await within(tx), {
    actorId,
    candidateId,
    captureId,
    manifestSha256,
    profile: "candidate",
  });
  if (match.status !== "applicationMatch") return match;
  const { attempt } = match;
  if (
    attempt.id !== event.attemptId ||
    attempt.sourceId !== event.sourceId ||
    attempt.editionId !== event.editionId ||
    attempt.generation !== event.generation ||
    completedAt !== match.completedAt
  )
    return blocked("eventMismatch");

  return { status: "locked" as const, match, completedAt };
}
