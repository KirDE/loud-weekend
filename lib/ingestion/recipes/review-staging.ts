import { stageEditionLifecycle } from "../edition-lifecycle-proposal-store.ts";
import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { within } from "../../transaction-bridge.ts";
import { Prisma, type PrismaClient } from "@prisma/client";
import { editionFactDecision, editionFactsIn } from "../edition-facts.ts";
import {
  type AdminRecipeRefresh,
  completeRecipeSourceLease,
  type SourceLeaseCompletion,
} from "../lease.ts";
import { createIngestionRun, finishIngestionRun } from "../repository.ts";
import { requiresProgramCandidateDateDecision, INGESTION_SCHEMA_VERSION } from "../types.ts";
import { RECIPE_WORKER_LABEL, type CaptureAttempt } from "./capture-store.ts";
import { recordConfirmedDates } from "./confirmed-dates.ts";
import { completeEarlyObservation } from "./early-observation-receipt.ts";
import { queueRecipeImportEvent } from "./import-event.ts";
import {
  completeCandidateHoldDigest,
  isOrdinaryAdmissionWarning,
  nextProgramDiagnostic,
  recordProgramCandidateAcknowledgement,
} from "./program-candidate-acknowledgement.ts";
import { programDiagnosticEpisodeIsOpen } from "./program-candidate-receipt.ts";
import { planProgramCandidate } from "./program-candidate-plan.ts";
import { planProgramRosterAdditions } from "./program-roster-plan.ts";
import { stageProgramCandidate } from "./program-candidate-staging.ts";
import { lockRecipeReviewInput } from "./review-preflight.ts";

/** Worker staging can only create a pending candidate for its own sealed capture. */
export function stageWorkerRecipeReview(
  db: PrismaClient,
  input: {
    captureId: string;
    sourceCommit: string;
    worker: CaptureAttempt;
    trigger: "SCHEDULE" | "MANUAL";
    adminRefresh?: AdminRecipeRefresh;
    earlyRequestId?: string;
  },
) {
  const { captureId: id, sourceCommit, trigger, earlyRequestId, adminRefresh } = input;
  const { id: attemptId, owner, updatedAt } = input.worker;
  const worker = { id: attemptId, owner, updatedAt: new Date(updatedAt) };
  return db.$transaction(
    async (tx) => {
      const match = await lockRecipeReviewInput(await within(tx), { id, worker });
      if (match.status !== "stagingMatch") return match;
      const previous = await tx.ingestionAttempt.findUnique({
        where: { recipeCaptureId: id },
        select: {
          candidate: {
            select: { id: true, reviewState: true, publishable: true, publishedAt: true },
          },
        },
      });
      if (previous) {
        if (!previous.candidate) throw new Error("Recipe staging history is incomplete");
        const { id: candidateId, reviewState, publishable, publishedAt } = previous.candidate;
        if (reviewState !== "PENDING" || publishable || publishedAt) {
          return { status: "blocked" as const, reason: "candidateNotPending" as const };
        }
        return { status: "staged" as const, candidateId };
      }

      if (match.programCandidate) {
        if (match.baseline.version !== 4 && match.baseline.version !== 5)
          throw new Error("Native ingestion candidate needs the edition baseline");
        return stageProgramCandidate(
          await within(tx),
          { ...match, baseline: match.baseline },
          worker,
          {
            sourceCommit,
            trigger,
            earlyRequestId,
            adminRefresh,
          },
        );
      }

      const { attempt, checkedAt, entryUrl, festivalSlug, manifestSha256, preview } = match;
      const endedAt = new Date(checkedAt);
      const startedAt = new Date(attempt.claimedAt);
      const unchangedDates =
        match.datePlan?.changes.length === 0 ? match.datePlan.observation : undefined;
      const run = await createIngestionRun(await within(tx), {
        trigger,
        totalSources: 1,
        sourceCommit,
        startedAt,
      });
      const stored = await tx.ingestionAttempt.create({
        data: {
          runId: run.id,
          recipeCaptureId: id,
          festivalSlug,
          requestedUrl: entryUrl,
          startedAt,
          endedAt,
          durationMs: endedAt.getTime() - startedAt.getTime(),
          parserVersions: { binding: preview.bindingRevision, recipe: preview.recipeRevision },
          status: unchangedDates ? "UNCHANGED" : "REVIEW",
          ...(match.datePlan && { finalUrl: entryUrl, httpStatus: 200 }),
        },
      });
      if (unchangedDates) {
        const acknowledged = await completeRecipeSourceLease(
          await within(tx),
          {
            id: attempt.sourceId,
            owner: worker.owner,
            updatedAt: worker.updatedAt,
            now: endedAt,
            outcome: "success",
          },
          {
            sourceId: attempt.sourceId,
            revision: attempt.revision,
            generation: attempt.generation,
            attemptId: attempt.id,
          },
          undefined,
          adminRefresh?.nextRunAt,
        );
        if (!acknowledged) throw new Error("Recipe observation lost its lease");
        const { url, observedAt } = unchangedDates;
        const evidence = { observedAt, urls: [url] };
        await recordConfirmedDates(
          await within(tx),
          match.baseline,
          unchangedDates,
          () => evidence,
        );
        await finishIngestionRun(await within(tx), run.id, endedAt);
        await tx.adminAuditEntry.create({
          data: {
            actorLabel: RECIPE_WORKER_LABEL,
            action: "ingestion.recipe.acknowledge-dates",
            target: stored.id,
            createdAt: endedAt,
            metadata: {
              captureId: id,
              attemptPinId: attempt.id,
              manifestSha256,
              expectedYear: preview.editionYear,
              dateObservation: unchangedDates,
            },
          },
        });
        return { status: "datesAcknowledged" as const };
      }
      const candidate = await tx.ingestionCandidate.create({
        data: {
          runId: run.id,
          attemptId: stored.id,
          festivalSlug,
          schemaVersion: INGESTION_SCHEMA_VERSION,
          sourceYear: preview.editionYear,
          normalized: {},
          warnings: [],
          publishable: false,
        },
        select: { id: true },
      });
      await finishIngestionRun(await within(tx), run.id, endedAt);
      await tx.adminAuditEntry.create({
        data: {
          actorLabel: RECIPE_WORKER_LABEL,
          action: "ingestion.recipe.stage",
          target: candidate.id,
          metadata: { captureId: id, attemptPinId: attempt.id, manifestSha256 },
        },
      });
      return { status: "staged" as const, candidateId: candidate.id };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

/** Hand an exact pending capture to human review without keeping an artificial live lease. */
export function completeStagedRecipeReview(
  db: PrismaClient,
  input: {
    captureId: string;
    candidateId: string;
    worker: CaptureAttempt;
    adminRefresh?: AdminRecipeRefresh;
    earlyRequestId?: string;
  },
) {
  const { captureId, candidateId, worker: identity, earlyRequestId, adminRefresh } = input;
  const worker = { ...identity, updatedAt: new Date(identity.updatedAt) };
  return db.$transaction(
    async (tx) => {
      const match = await lockRecipeReviewInput(await within(tx), { id: captureId, worker });
      if (match.status !== "stagingMatch") return match;
      const { attempt, checkedAt, preview } = match;
      const now = new Date(checkedAt);
      const completion: SourceLeaseCompletion = {
        id: attempt.sourceId,
        owner: worker.owner,
        updatedAt: worker.updatedAt,
        now,
        outcome: "success",
      };
      const pin = {
        sourceId: attempt.sourceId,
        revision: attempt.revision,
        generation: attempt.generation,
        attemptId: attempt.id,
      };
      const acknowledged = earlyRequestId
        ? await completeEarlyObservation(await within(tx), earlyRequestId, completion, pin, {
            candidateId,
          })
        : await completeRecipeSourceLease(
            await within(tx),
            completion,
            pin,
            candidateId,
            adminRefresh?.nextRunAt,
          );
      if (!acknowledged)
        return { status: "blocked" as const, reason: "candidateNotPending" as const };
      const candidatePlan =
        match.programCandidate && (match.baseline.version === 4 || match.baseline.version === 5)
          ? await planProgramCandidate(
              await within(tx),
              match.baseline,
              match.programCandidate,
              match.programCandidatePolicy ?? match.programReviewOnly,
              adminRefresh ? "adminRefresh" : undefined,
              match,
            )
          : undefined;
      // Only a warning without a proposed change can supply a manual repair receipt.
      if (
        adminRefresh &&
        (candidatePlan?.status !== "planned" ||
          candidatePlan.result.changes.length ||
          !candidatePlan.result.candidate.warnings.length)
      )
        return { status: "completed" as const };
      const admissionWarning =
        !match.programCompleteCandidate &&
        match.programRequiredHtml &&
        candidatePlan?.status === "planned" &&
        !candidatePlan.result.publishable &&
        isOrdinaryAdmissionWarning(candidatePlan.result.candidate);
      const pageRoster = match.programReviewPageSequenceRoster && !match.programDiagnostic;
      const rosterAdditions =
        (match.programReviewRosterAdditions || pageRoster) &&
        candidatePlan?.status === "planned" &&
        (!match.programCandidatePolicy ||
          candidatePlan.announcementDecision === "rosterAdditions") &&
        (match.baseline.version === 4 || match.baseline.version === 5) &&
        (
          await planProgramRosterAdditions(
            await within(tx),
            match.baseline,
            candidatePlan,
            pageRoster,
          )
        ).status === "planned";
      const completePlanSha256 =
        !rosterAdditions &&
        match.programCompleteCandidate &&
        !match.programDiagnostic &&
        match.programCandidate &&
        candidatePlan?.status === "planned"
          ? completeCandidateHoldDigest(
              match.programCandidate,
              candidatePlan.result,
              Boolean(match.programReviewOnly || match.programCandidatePolicy),
            )
          : undefined;
      let diagnosticEpisode: string | undefined;
      if (
        candidatePlan?.status === "planned" &&
        (completePlanSha256 ||
          ((admissionWarning || candidatePlan.result.changes.length === 0) &&
            candidatePlan.result.candidate.warnings.length > 0))
      ) {
        const diagnostic =
          completePlanSha256 ||
          admissionWarning ||
          (match.programDiagnostic && !candidatePlan.result.candidate.evidence.length)
            ? await nextProgramDiagnostic(await within(tx), attempt, {
                candidateId,
                attemptPinId: attempt.id,
                expectedYear: preview.editionYear,
                completedAt: now,
                normalized: JSON.parse(JSON.stringify(candidatePlan.result.candidate)),
                completePlanSha256,
                ...(admissionWarning && { kind: "ordinaryAdmissionUnproven" as const }),
              })
            : undefined;
        diagnosticEpisode = diagnostic?.episodeSha256;
        const { attemptId } = await tx.ingestionCandidate.findUniqueOrThrow({
          where: { id: candidateId },
          select: { attemptId: true },
        });
        await recordProgramCandidateAcknowledgement(await within(tx), {
          attemptId,
          checkedAt: now,
          captureId,
          attemptPinId: attempt.id,
          manifestSha256: match.manifestSha256,
          candidateId,
          expectedYear: preview.editionYear,
          publicationId: null,
          ...(diagnostic && { diagnostic }),
        });
      }
      if (candidatePlan?.status === "planned" && candidatePlan.result.candidate.lifecycle)
        await stageEditionLifecycle(await within(tx), {
          editionId: attempt.editionId,
          parserVersion: preview.recipeId + "@" + preview.recipeRevision,
          proposal: candidatePlan.result.candidate.lifecycle,
        });
      // Keep the exact acknowledgement above, but never start an automated decision from a refresh.
      if (adminRefresh) return { status: "completed" as const };
      const warningHold =
        diagnosticEpisode !== undefined &&
        (await programDiagnosticEpisodeIsOpen(await within(tx), diagnosticEpisode));
      const facts =
        candidatePlan?.status === "planned" && editionFactsIn(candidatePlan.result.candidate);
      if (
        facts ||
        warningHold ||
        rosterAdditions ||
        (candidatePlan?.status === "planned" &&
          !completePlanSha256 &&
          !match.programReviewOnly &&
          !match.programCandidatePolicy &&
          requiresProgramCandidateDateDecision(candidatePlan.result))
      ) {
        await queueRecipeImportEvent(
          await within(tx),
          {
            sourceId: attempt.sourceId,
            attemptId: attempt.id,
            candidateId,
            notice: "review",
            profile: "candidate",
            ...(rosterAdditions && {
              decision: pageRoster
                ? ("pageRosterAdditions" as const)
                : ("rosterAdditions" as const),
            }),
            ...(facts && { decision: editionFactDecision(facts.kind) }),
            ...(warningHold && {
              decision: completePlanSha256
                ? ("completeCandidateHold" as const)
                : admissionWarning
                  ? ("admissionWarningHold" as const)
                  : ("warningHold" as const),
            }),
            editionId: attempt.editionId,
            captureId,
            generation: attempt.generation,
            manifestSha256: match.manifestSha256,
          },
          now,
        );
      }
      const review = { sourceId: attempt.sourceId, attemptId: attempt.id, candidateId };
      if (match.datePlan?.changes.length)
        await queueRecipeImportEvent(
          await within(tx),
          {
            ...review,
            notice: "review",
            profile: "dates",
            editionId: attempt.editionId,
            captureId,
            generation: attempt.generation,
            manifestSha256: match.manifestSha256,
          },
          now,
        );
      if (match.reviewScope)
        await queueRecipeImportEvent(
          await within(tx),
          { ...review, notice: "review", profile: "lineup" },
          now,
        );
      return { status: "completed" as const };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}
