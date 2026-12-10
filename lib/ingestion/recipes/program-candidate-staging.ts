import type { Prisma } from "@prisma/client";
import { publishLockedProgramCandidate } from "../../catalog/publication.ts";
import { completeRecipeSourceLease } from "../lease.ts";
import {
  createIngestionRun,
  finishIngestionRun,
  recordIngestionCandidate,
  recordSuccessfulIngestionCheck,
} from "../repository.ts";
import { RECIPE_WORKER_LABEL, type CaptureAttempt } from "./capture-store.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { planProgramCandidate, programCandidateAcknowledgement } from "./program-candidate-plan.ts";
import type { lockRecipeReviewInput } from "./review-preflight.ts";

type Match = Extract<Awaited<ReturnType<typeof lockRecipeReviewInput>>, { status: "stagingMatch" }>;
type CandidateMatch = Match & { baseline: Extract<RecipeCatalogueContext, { version: 4 | 5 }> };

/** Persist the original candidate and its exact decision in the current native attempt transaction. */
export async function stageProgramCandidate(
  tx: Prisma.TransactionClient,
  match: CandidateMatch,
  worker: CaptureAttempt,
  { sourceCommit, trigger }: { sourceCommit: string; trigger: "SCHEDULE" | "MANUAL" },
) {
  const {
    captureId,
    attempt,
    checkedAt,
    entryUrl,
    festivalSlug,
    manifestSha256,
    preview,
    programCandidate,
  } = match;
  if (!programCandidate) throw new Error("Missing native ingestion candidate");
  const plan = await planProgramCandidate(tx, match.baseline, programCandidate);
  if (plan.status === "blocked") return plan;
  const { result } = plan;
  const status = result.publishable
    ? "PUBLISHABLE"
    : result.reviewReasons.length
      ? "REVIEW"
      : "UNCHANGED";
  const endedAt = new Date(checkedAt);
  const startedAt = new Date(attempt.claimedAt);
  const run = await createIngestionRun(tx, { trigger, totalSources: 1, sourceCommit, startedAt });
  const previous = await tx.ingestionCandidate.findFirst({
    where: {
      sourceYear: match.baseline.year,
      attempt: {
        OR: [
          { recipeCapture: { sourceId: attempt.sourceId } },
          { recipeCaptureId: null, requestedUrl: entryUrl, festivalSlug },
        ],
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  const stored = await tx.ingestionAttempt.create({
    data: {
      runId: run.id,
      recipeCaptureId: captureId,
      festivalSlug,
      requestedUrl: entryUrl,
      finalUrl: match.programEntryFetchUrl ?? entryUrl,
      httpStatus: 200,
      startedAt,
      endedAt,
      durationMs: endedAt.getTime() - startedAt.getTime(),
      parserVersions: { binding: preview.bindingRevision, recipe: preview.recipeRevision },
      status,
    },
  });
  const candidate = await recordIngestionCandidate(tx, {
    runId: run.id,
    attemptId: stored.id,
    festivalSlug,
    sourceYear: match.baseline.year,
    supersedesId: previous?.id,
    result,
  });

  if (status === "REVIEW") {
    await finishIngestionRun(tx, run.id, endedAt);
    await tx.adminAuditEntry.create({
      data: {
        actorLabel: RECIPE_WORKER_LABEL,
        action: "ingestion.recipe.stage",
        target: candidate.id,
        metadata: {
          captureId,
          attemptPinId: attempt.id,
          manifestSha256,
        },
      },
    });
    return { status: "staged" as const, candidateId: candidate.id };
  }

  const publication = result.publishable
    ? await publishLockedProgramCandidate(tx, {
        attemptId: stored.id,
        captureId,
        editionId: attempt.editionId,
        result,
        sourceCommit,
        notificationEvents: plan.notificationEvents,
      })
    : null;
  const completed = await completeRecipeSourceLease(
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
  );
  if (!completed) throw new Error("Native ingestion candidate lost its source lease");
  await recordSuccessfulIngestionCheck(tx, festivalSlug, endedAt, stored.id);
  await finishIngestionRun(tx, run.id, endedAt);
  await recordProgramCandidateAcknowledgement(tx, {
    attemptId: stored.id,
    checkedAt: endedAt,
    captureId,
    attemptPinId: attempt.id,
    manifestSha256,
    candidateId: candidate.id,
    expectedYear: preview.editionYear,
    publicationId: publication?.id ?? null,
  });
  return { status: "candidateAcknowledged" as const, publicationId: publication?.id ?? null };
}

export function recordProgramCandidateAcknowledgement(
  tx: Prisma.TransactionClient,
  {
    attemptId,
    checkedAt,
    ...metadata
  }: {
    attemptId: string;
    checkedAt: Date;
    captureId: string;
    attemptPinId: string;
    manifestSha256: string;
    candidateId: string;
    expectedYear: number;
    publicationId: string | null;
  },
) {
  return tx.adminAuditEntry.create({
    data: {
      actorLabel: RECIPE_WORKER_LABEL,
      action: programCandidateAcknowledgement,
      target: attemptId,
      createdAt: checkedAt,
      metadata,
    },
  });
}
