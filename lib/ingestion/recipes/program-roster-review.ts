import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import {
  createReviewedLineupArtists,
  publishReviewedRosterAdditions,
} from "../../catalog/publication.ts";
import { migrationDigest } from "../recipe-migration-parity.ts";
import { readProgramCandidateEvent, type ProgramCandidateReviewEvent } from "./import-event.ts";
import { planProgramCandidate } from "./program-candidate-plan.ts";
import { readProgramCandidateApproval } from "./program-candidate-receipt.ts";
import { planProgramRosterAdditions } from "./program-roster-plan.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  programCandidateApprovalAction,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });
const approvalSource = { decisionSource: "candidateEvent" } as const;

export async function reviewProgramRosterEvent(
  db: PrismaClient,
  {
    actorId,
    event,
    decisionSha256,
  }: {
    actorId: string;
    event: ProgramCandidateReviewEvent;
    decisionSha256?: string;
  },
) {
  if (actorId !== OPERATOR_ID || event.decision !== "rosterAdditions")
    return blocked("eventMismatch");
  const { candidateId, captureId, manifestSha256 } = event;
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const completedAt = await readProgramCandidateEvent(tx, event);
      if (!completedAt) return blocked("eventMismatch");
      const previous = await readProgramCandidateApproval(tx, candidateId);
      if (previous.status !== "missing") {
        return previous.status === "approved" &&
          previous.roster &&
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

      const match = await lockCompletedRecipeCandidate(tx, {
        actorId,
        candidateId,
        captureId,
        manifestSha256,
        profile: "candidate",
      });
      if (match.status !== "applicationMatch") return match;
      const { attempt, baseline, programCandidate } = match;
      if (
        attempt.id !== event.attemptId ||
        attempt.sourceId !== event.sourceId ||
        attempt.editionId !== event.editionId ||
        attempt.generation !== event.generation ||
        completedAt !== match.completedAt
      )
        return blocked("eventMismatch");
      if (
        !match.programReviewRosterAdditions ||
        match.programDiagnostic ||
        !programCandidate ||
        (baseline.version !== 4 && baseline.version !== 5) ||
        programCandidate.fetchedAt > completedAt ||
        completedAt > match.checkedAt
      )
        return blocked("candidateDecisionUnproven");
      const plan = await planProgramCandidate(
        tx,
        baseline,
        programCandidate,
        match.programCandidatePolicy ?? true,
      );
      if (plan.status !== "planned") return plan;
      const additions = await planProgramRosterAdditions(tx, baseline, plan);
      if (!additions) return blocked("candidateDecisionUnproven");
      const pending = await tx.ingestionCandidate.findUniqueOrThrow({
        where: { id: candidateId },
        select: {
          normalized: true,
          diffs: {
            select: { field: true, beforeValue: true, afterValue: true, reviewRequired: true },
          },
        },
      });
      const expectedDiffs = plan.result.changes.map(({ field, before, after, reviewRequired }) =>
        JSON.stringify([field, before ?? null, after ?? null, reviewRequired]),
      );
      const storedDiffs = pending.diffs.map(({ field, beforeValue, afterValue, reviewRequired }) =>
        JSON.stringify([field, beforeValue, afterValue, reviewRequired]),
      );
      if (
        migrationDigest(JSON.parse(JSON.stringify(pending.normalized))) !==
          migrationDigest(JSON.parse(JSON.stringify(plan.result.candidate))) ||
        !isDeepStrictEqual(expectedDiffs.sort(), storedDiffs.sort())
      )
        return blocked("candidateDecisionUnproven");

      const intent = {
        captureId,
        manifestSha256,
        decisionSha256: migrationDigest({
          event,
          completedAt,
          baseline,
          result: plan.result,
          additions,
        }),
      };
      if (decisionSha256 === undefined) {
        return {
          status: "ready" as const,
          intent,
          additions,
          requiresRosterApproval: true as const,
          binding: {
            editionId: attempt.editionId,
            editionYear: baseline.year,
            festivalSlug: match.festivalSlug,
            revision: attempt.revision,
            generation: attempt.generation,
          },
          interval: { startDate: baseline.startDate, endDate: baseline.endDate },
        };
      }
      if (intent.decisionSha256 !== decisionSha256) return blocked("intentMismatch");

      const names = additions.flatMap(({ artists }) =>
        artists.filter(({ id }) => id === null).map(({ name }) => name),
      );
      const createdArtists = [];
      if (names.length) {
        const [group] = additions;
        if (group.field !== "lineup" || additions.length !== 1 || !group.creationEvidence)
          return blocked("candidateDecisionUnproven");
        const created = await createReviewedLineupArtists(tx, names, group.evidence.observedAt);
        createdArtists.push(...created.artists.map(({ id, name }) => ({ id, name })));
      }
      const ids = new Map(createdArtists.map(({ name, id }) => [name, id]));
      const applied = additions.map(({ field, artists, evidence }) => ({
        field,
        evidence,
        artists: artists.map(({ id, name }) => {
          const resolved = id ?? ids.get(name);
          if (!resolved) throw new Error("Missing reviewed artist creation");
          return { id: resolved, name };
        }),
      }));
      if (createdArtists.length) {
        // Any disagreement after creation must abort the serializable transaction.
        const current = await planProgramCandidate(
          tx,
          baseline,
          programCandidate,
          match.programCandidatePolicy,
        );
        if (
          current.status !== "planned" ||
          !isDeepStrictEqual(current.result, plan.result) ||
          !isDeepStrictEqual(await planProgramRosterAdditions(tx, baseline, current), applied)
        )
          throw new Error("Reviewed roster changed during artist creation");
      }
      const mapping = createdArtists.length ? { createdArtists } : {};
      const roster = applied.map(({ field, artists }) => ({
        field,
        artistIds: artists.map(({ id }) => id),
      }));
      const group = (field: "headliners" | "lineup") => {
        const match = applied.find((entry) => entry.field === field);
        return (
          match && {
            artistIds: match.artists.map(({ id }) => id),
            lineupSource: { url: match.evidence.sourceUrl, observedAt: match.evidence.observedAt },
          }
        );
      };
      const publication = await publishReviewedRosterAdditions(
        tx,
        {
          sourceId: recipeReviewPublicationKey(candidateId),
          editionId: attempt.editionId,
          editionYear: baseline.year,
          festivalSlug: match.festivalSlug,
          headliners: group("headliners"),
          lineup: group("lineup"),
          evidence: { intent, event, additions, ...mapping },
        },
        { advanceSourceClock: true },
      );
      if (!publication) throw new Error("Missing reviewed roster publication");
      const approval = await recordRecipeApproval(tx, {
        actorId,
        candidateId,
        checkedAt: match.checkedAt,
        action: programCandidateApprovalAction,
        publicationId: publication.id,
        metadata: {
          intent,
          attemptPinId: attempt.id,
          completedAt,
          eventId: event.eventId,
          roster,
          ...mapping,
        },
      });
      return { ...approval, ...approvalSource };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
