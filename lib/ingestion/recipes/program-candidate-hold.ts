import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { isPrismaSerializationConflict } from "../../prisma-errors.ts";
import { jsonDigest } from "./json-digest.ts";
import { readProgramCandidateEvent, type ProgramCandidateReviewEvent } from "./import-event.ts";
import {
  completeCandidateHoldDigest,
  isOrdinaryAdmissionWarning,
  readProgramDiagnosticAcknowledgement,
} from "./program-candidate-acknowledgement.ts";
import {
  candidateHoldActorLabel,
  programCandidateHoldAction,
  programCandidateHoldReceipt,
  programDiagnosticEpisodeIsOpen,
  readWarningHold,
} from "./program-candidate-receipt.ts";
import { planProgramCandidate } from "./program-candidate-plan.ts";
import { planProgramRosterAdditions } from "./program-roster-plan.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import { within } from "../../transaction-bridge.ts";

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });

type Command = {
  actorId: string;
  event: ProgramCandidateReviewEvent;
} & (
  | { operation: "inspectProgramCandidateEvent" }
  | { operation: "holdProgramCandidateEvent"; decisionSha256: string }
);

function held(
  auditId: string,
  reason: "noFacts" | "ordinaryAdmissionUnproven" | "unresolvedCandidate",
) {
  return { status: "held" as const, reason, auditId };
}

function summary(values: string[]) {
  return values
    .slice(0, 8)
    .map((value) =>
      value
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, 320),
    )
    .filter(Boolean);
}

export async function reviewProgramCandidateHold(
  db: PrismaClient,
  { actorId, event, ...command }: Command,
) {
  const complete = event.decision === "completeCandidateHold";
  const admissionHold = event.decision === "admissionWarningHold";
  if (actorId !== OPERATOR_ID || (!complete && !admissionHold && event.decision !== "warningHold"))
    return blocked("eventMismatch");
  const reason = complete
    ? "unresolvedCandidate"
    : admissionHold
      ? "ordinaryAdmissionUnproven"
      : "noFacts";
  const { candidateId, captureId, manifestSha256 } = event;
  const inspect = command.operation === "inspectProgramCandidateEvent";
  for (let retries = 0; ; retries++) {
    try {
      return await db.$transaction(
        async (tx) => {
          await lockRecipeReviewAdministrator(await within(tx), actorId);
          const completedAt = await readProgramCandidateEvent(await within(tx), event);
          if (!completedAt) return blocked("eventMismatch");
          const previous = await readWarningHold(await within(tx), { target: candidateId });
          if (previous.status !== "missing") {
            return previous.status === "recorded" &&
              previous.reason === reason &&
              previous.completedAt === completedAt &&
              isDeepStrictEqual(previous.event, event) &&
              (inspect || previous.decisionSha256 === command.decisionSha256)
              ? held(previous.auditId, reason)
              : blocked("decisionConflict");
          }

          const match = await lockCompletedRecipeCandidate(await within(tx), {
            actorId,
            candidateId,
            captureId,
            manifestSha256,
            profile: "candidate",
          });
          if (match.status !== "applicationMatch") return match;
          const { attempt, baseline, programCandidate, programDiagnostic, checkedAt } = match;
          if (
            event.sourceId !== attempt.sourceId ||
            event.attemptId !== attempt.id ||
            event.editionId !== attempt.editionId ||
            event.generation !== attempt.generation ||
            completedAt !== match.completedAt ||
            !programCandidate ||
            (complete
              ? !match.programCompleteCandidate || programDiagnostic
              : admissionHold
                ? !match.programRequiredHtml || programDiagnostic
                : !programDiagnostic) ||
            (baseline.version !== 4 && baseline.version !== 5) ||
            programCandidate.fetchedAt > completedAt ||
            completedAt > checkedAt
          )
            return blocked("candidateDecisionUnproven");
          const policy = complete && (match.programCandidatePolicy ?? match.programReviewOnly);
          const plan = await planProgramCandidate(
            await within(tx),
            baseline,
            programCandidate,
            policy,
            undefined,
            match,
          );
          if (plan.status === "blocked") return plan;
          if (
            !complete &&
            (plan.result.publishable ||
              (admissionHold
                ? !isOrdinaryAdmissionWarning(plan.result.candidate)
                : plan.result.changes.length > 0 || plan.result.candidate.evidence.length > 0) ||
              !plan.result.candidate.warnings.length)
          )
            return blocked("candidateDecisionUnproven");
          const diagnostic = await readProgramDiagnosticAcknowledgement(
            await within(tx),
            event,
            baseline.year,
            completedAt,
          );
          if (
            !diagnostic ||
            diagnostic.observationSha256 !==
              jsonDigest(JSON.parse(JSON.stringify(plan.result.candidate)))
          )
            return blocked("candidateDecisionUnproven");
          const planSha256 =
            diagnostic.kind === "completeCandidate" ? diagnostic.planSha256 : undefined;
          const roster =
            complete &&
            (match.programReviewRosterAdditions || match.programReviewPageSequenceRoster) &&
            (await planProgramRosterAdditions(
              await within(tx),
              baseline,
              plan,
              match.programReviewPageSequenceRoster,
            ));
          if (
            complete &&
            (!planSha256 ||
              planSha256 !==
                completeCandidateHoldDigest(programCandidate, plan.result, Boolean(policy)) ||
              (roster && roster.status === "planned"))
          )
            return blocked("candidateDecisionUnproven");
          if (!(await programDiagnosticEpisodeIsOpen(await within(tx), diagnostic.episodeSha256)))
            return blocked("episodeSettled");
          const decisionSha256 = jsonDigest({
            event,
            completedAt,
            revision: attempt.revision,
            baseline,
            observationSha256: diagnostic.observationSha256,
            ...(planSha256 && { planSha256 }),
          });
          if (inspect)
            return {
              status: "ready" as const,
              reason,
              decisionSha256,
              editionYear: baseline.year,
              revision: attempt.revision,
              warningCount: plan.result.candidate.warnings.length,
              warnings: summary(plan.result.candidate.warnings),
              ...(complete && {
                changeCount: plan.result.changes.length,
                reasonCount: plan.result.reviewReasons.length,
                reviewReasons: summary(plan.result.reviewReasons),
                planSha256,
              }),
              ...(roster &&
                "nameConflicts" in roster && {
                  nameConflictCount: roster.nameConflictCount,
                  nameConflicts: roster.nameConflicts,
                }),
            };
          if (command.decisionSha256 !== decisionSha256) return blocked("intentMismatch");
          const evidence = programCandidateHoldReceipt.parse({
            event,
            completedAt,
            decisionSha256,
            reason,
            ...(planSha256 && { planSha256 }),
          });
          const audit = await tx.adminAuditEntry.create({
            data: {
              actorId,
              actorLabel: candidateHoldActorLabel,
              action: programCandidateHoldAction,
              target: candidateId,
              resourceKey: diagnostic.episodeSha256,
              metadata: { ...evidence, event },
            },
            select: { id: true },
          });
          return held(audit.id, reason);
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          timeout: PROGRAM_TRANSACTION_MS,
        },
      );
    } catch (error) {
      if (retries >= 2 || !isPrismaSerializationConflict(error)) throw error;
    }
  }
}
