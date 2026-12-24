import { stageEditionLifecycle } from "../edition-lifecycle-proposal-store.ts";
import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { Prisma, type PrismaClient } from "@prisma/client";
import { editionFactDecision, editionFactsIn } from "../edition-facts.ts";
import {
  type AdminRecipeRefresh,
  completeRecipeSourceLease,
  type SourceLeaseCompletion,
} from "../lease.ts";
import {
  createIngestionRun,
  finishIngestionRun,
  recordSuccessfulIngestionCheck,
} from "../repository.ts";
import { requiresProgramCandidateDateDecision, INGESTION_SCHEMA_VERSION } from "../types.ts";
import {
  advanceArchiveReviewEpisode,
  closeArchiveReviewEpisode,
  readSettledArchiveReview,
} from "./archive-review-episode.ts";
import { RECIPE_WORKER_LABEL, type CaptureAttempt } from "./capture-store.ts";
import { findSharedOriginDenial } from "./capture.ts";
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
import { recipeCollectionOutcome } from "./replay.ts";
import { lockRecipeReviewInput } from "./review-preflight.ts";

/**
 * Record one pending candidate for a sealed capture. This internal handoff has
 * no legacy candidate payload, scheduler effects or authority to publish.
 */
export function stageRecipeReview(
  db: PrismaClient,
  input: { captureId: string; sourceCommit: string; actorId: string },
) {
  return stageReview(db, input, { actorId: input.actorId }, "MANUAL");
}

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
  const { id, owner, updatedAt } = input.worker;
  return stageReview(
    db,
    input,
    { worker: { id, owner, updatedAt: new Date(updatedAt) } },
    input.trigger,
  );
}

async function stageReview(
  db: PrismaClient,
  {
    captureId: id,
    sourceCommit,
    earlyRequestId,
    adminRefresh,
  }: {
    adminRefresh?: AdminRecipeRefresh;
    captureId: string;
    sourceCommit: string;
    earlyRequestId?: string;
  },
  authority: { actorId: string } | { worker: CaptureAttempt },
  trigger: "SCHEDULE" | "MANUAL",
) {
  return db.$transaction(
    async (tx) => {
      const match = await lockRecipeReviewInput(tx, { id, ...authority });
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

      // Allow the exact previously staged handoff above, but never create a new
      // candidate from evidence collected before a shared-origin deferral.
      if (findSharedOriginDenial(match.acquisitionFailures ?? []))
        return { status: "blocked" as const, reason: "acquisitionDeferred" as const };

      if (match.programCandidate) {
        if (
          !("worker" in authority) ||
          (match.baseline.version !== 4 && match.baseline.version !== 5)
        )
          throw new Error(
            "Native ingestion candidate needs the original worker and edition baseline",
          );
        return stageProgramCandidate(tx, { ...match, baseline: match.baseline }, authority.worker, {
          sourceCommit,
          trigger,
          earlyRequestId,
          adminRefresh,
        });
      }

      const { attempt, checkedAt, entryUrl, festivalSlug, manifestSha256, preview } = match;
      const endedAt = new Date(checkedAt);
      const startedAt = new Date(attempt.claimedAt);
      const outcome = recipeCollectionOutcome(preview.steps);
      const archive = match.archiveWatch?.outcome === "archive" ? match.archiveWatch : undefined;
      const unchangedDates =
        match.datePlan?.changes.length === 0 ? match.datePlan.observation : undefined;
      const archiveRejection =
        outcome === "success" && match.archiveEvidenceSha256
          ? await readSettledArchiveReview(tx, {
              sourceId: attempt.sourceId,
              editionId: attempt.editionId,
              generation: attempt.generation,
              revision: attempt.revision,
              evidenceSha256: match.archiveEvidenceSha256,
            })
          : null;
      const settled = archive
        ? {
            action: "ingestion.recipe.acknowledge-archive",
            metadata: { archive },
            status: "archiveAcknowledged" as const,
          }
        : unchangedDates
          ? {
              action: "ingestion.recipe.acknowledge-dates",
              metadata: { dateObservation: unchangedDates },
              status: "datesAcknowledged" as const,
            }
          : archiveRejection
            ? {
                action: "ingestion.recipe.reuse-archive-rejection",
                metadata: { archiveRejection },
                status: "archiveReviewSettled" as const,
              }
            : null;
      const run = await createIngestionRun(tx, {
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
          status: archive || unchangedDates ? "UNCHANGED" : "REVIEW",
          error: outcome === "success" ? null : `Recipe collection: ${outcome}`,
          ...((match.archiveWatch || match.datePlan) && {
            finalUrl: match.archiveEntryFetchUrl ?? entryUrl,
            httpStatus: 200,
          }),
        },
      });
      if (settled) {
        if (!("worker" in authority)) throw new Error("Recipe observation requires a worker lease");
        const { worker } = authority;
        const acknowledged = await completeRecipeSourceLease(
          tx,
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
        if (archive) await closeArchiveReviewEpisode(tx, attempt.sourceId);
        if (unchangedDates) {
          const { url, observedAt } = unchangedDates;
          const evidence = { observedAt, urls: [url] };
          await recordConfirmedDates(tx, match.baseline, unchangedDates, () => evidence);
        }
        await recordSuccessfulIngestionCheck(tx, festivalSlug, endedAt, stored.id);
        await finishIngestionRun(tx, run.id, endedAt);
        await tx.adminAuditEntry.create({
          data: {
            actorLabel: RECIPE_WORKER_LABEL,
            action: settled.action,
            target: stored.id,
            ...(unchangedDates && { createdAt: endedAt }),
            metadata: {
              captureId: id,
              attemptPinId: attempt.id,
              manifestSha256,
              expectedYear: preview.editionYear,
              ...settled.metadata,
            },
          },
        });
        return { status: settled.status };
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
      await finishIngestionRun(tx, run.id, endedAt);
      await tx.adminAuditEntry.create({
        data: {
          actorId: "actorId" in authority ? authority.actorId : null,
          actorLabel: "worker" in authority ? RECIPE_WORKER_LABEL : "administrator",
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
      const match = await lockRecipeReviewInput(tx, { id: captureId, worker });
      if (match.status !== "stagingMatch") return match;
      const { attempt, checkedAt, preview } = match;
      const now = new Date(checkedAt);
      // Required collection is checked by preflight. An optional failure can leave
      // usable evidence but does not refresh the source or reset native backoff.
      const outcome = recipeCollectionOutcome(preview.steps);
      const completion: SourceLeaseCompletion = {
        id: attempt.sourceId,
        owner: worker.owner,
        updatedAt: worker.updatedAt,
        now,
        outcome,
      };
      const pin = {
        sourceId: attempt.sourceId,
        revision: attempt.revision,
        generation: attempt.generation,
        attemptId: attempt.id,
      };
      const acknowledged = earlyRequestId
        ? await completeEarlyObservation(tx, earlyRequestId, completion, pin, { candidateId })
        : await completeRecipeSourceLease(
            tx,
            completion,
            pin,
            candidateId,
            adminRefresh?.nextRunAt,
          );
      if (!acknowledged)
        return { status: "blocked" as const, reason: "candidateNotPending" as const };
      const successfulAttempt =
        match.archiveWatch || match.datePlan || match.programCandidate
          ? await tx.ingestionCandidate.findUniqueOrThrow({
              where: { id: candidateId },
              select: { attemptId: true },
            })
          : undefined;
      if (successfulAttempt)
        await recordSuccessfulIngestionCheck(
          tx,
          match.festivalSlug,
          now,
          successfulAttempt.attemptId,
        );
      const lineup = match.reviewScope === "scopedLineupAdditions";
      const admission = outcome === "success" && match.admissionObservation;
      const dates = outcome === "success" && match.datePlan && match.datePlan.changes.length > 0;
      const archive = outcome === "success" && match.archiveEvidenceSha256;
      const candidatePlan =
        outcome === "success" &&
        match.programCandidate &&
        (match.baseline.version === 4 || match.baseline.version === 5)
          ? await planProgramCandidate(
              tx,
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
        return { status: "completed" as const, outcome };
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
        (await planProgramRosterAdditions(tx, match.baseline, candidatePlan, pageRoster)).status ===
          "planned";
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
        successfulAttempt &&
        candidatePlan?.status === "planned" &&
        (completePlanSha256 ||
          ((admissionWarning || candidatePlan.result.changes.length === 0) &&
            candidatePlan.result.candidate.warnings.length > 0))
      ) {
        const diagnostic =
          completePlanSha256 ||
          admissionWarning ||
          (match.programDiagnostic && !candidatePlan.result.candidate.evidence.length)
            ? await nextProgramDiagnostic(tx, attempt, {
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
        await recordProgramCandidateAcknowledgement(tx, {
          attemptId: successfulAttempt.attemptId,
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
        await stageEditionLifecycle(tx, {
          editionId: attempt.editionId,
          parserVersion: preview.recipeId + "@" + preview.recipeRevision,
          proposal: candidatePlan.result.candidate.lifecycle,
        });
      // Keep the exact acknowledgement above, but never start an automated decision from a refresh.
      if (adminRefresh) return { status: "completed" as const, outcome };
      const warningHold =
        diagnosticEpisode !== undefined &&
        (await programDiagnosticEpisodeIsOpen(tx, diagnosticEpisode));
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
          tx,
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
      if (archive) {
        await advanceArchiveReviewEpisode(
          tx,
          {
            sourceId: attempt.sourceId,
            editionId: attempt.editionId,
            generation: attempt.generation,
            revision: attempt.revision,
            evidenceSha256: archive,
          },
          {
            attemptPinId: attempt.id,
            candidateId,
            captureId,
            manifestSha256: match.manifestSha256,
          },
        );
      }
      if (archive || admission || dates || preview.observations.organizerName?.interval || lineup) {
        await queueRecipeImportEvent(
          tx,
          {
            sourceId: attempt.sourceId,
            attemptId: attempt.id,
            notice: "review",
            candidateId,
            ...(admission || dates
              ? {
                  profile: admission ? ("admission" as const) : ("dates" as const),
                  editionId: attempt.editionId,
                  captureId,
                  generation: attempt.generation,
                  manifestSha256: match.manifestSha256,
                }
              : archive
                ? { profile: "archive" as const }
                : lineup && { profile: "lineup" as const }),
          },
          now,
        );
      }
      return { status: "completed" as const, outcome };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}
