import type { Prisma } from "@prisma/client";
import {
  publishAgentEditionFacts,
  publishLockedProgramCandidate,
} from "../../catalog/publication.ts";
import { editionFactsIn } from "../edition-facts.ts";
import { type AdminRecipeRefresh, completeRecipeSourceLease } from "../lease.ts";
import { createIngestionRun, finishIngestionRun, recordIngestionCandidate } from "../repository.ts";
import { RECIPE_WORKER_LABEL, type CaptureAttempt } from "./capture-store.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { recordConfirmedDates } from "./confirmed-dates.ts";
import { completeEarlyObservation } from "./early-observation-receipt.ts";
import { recordProgramCandidateAcknowledgement } from "./program-candidate-acknowledgement.ts";
import { planProgramCandidate } from "./program-candidate-plan.ts";
import type { lockRecipeReviewInput } from "./review-preflight.ts";
import { within } from "../../transaction-bridge.ts";

type Match = Extract<Awaited<ReturnType<typeof lockRecipeReviewInput>>, { status: "stagingMatch" }>;
type CandidateMatch = Match & { baseline: Extract<RecipeCatalogueContext, { version: 4 | 5 }> };

/** Persist the original candidate and its exact decision in the current native attempt transaction. */
export async function stageProgramCandidate(
  tx: Prisma.TransactionClient,
  match: CandidateMatch,
  worker: CaptureAttempt,
  {
    sourceCommit,
    trigger,
    earlyRequestId,
    adminRefresh,
  }: {
    adminRefresh?: AdminRecipeRefresh;
    sourceCommit: string;
    trigger: "SCHEDULE" | "MANUAL";
    earlyRequestId?: string;
  },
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
  const plan = await planProgramCandidate(
    await within(tx),
    match.baseline,
    programCandidate,
    match.programCandidatePolicy ?? match.programReviewOnly,
    adminRefresh ? "adminRefresh" : undefined,
    match,
  );
  if (plan.status === "blocked") return plan;
  const { result } = plan;
  if (earlyRequestId && result.publishable)
    throw new Error("Early archive observation cannot publish");
  const status = result.publishable
    ? "PUBLISHABLE"
    : result.reviewReasons.length
      ? "REVIEW"
      : "UNCHANGED";
  const endedAt = new Date(checkedAt);
  const startedAt = new Date(attempt.claimedAt);
  const run = await createIngestionRun(await within(tx), {
    trigger,
    totalSources: 1,
    sourceCommit,
    startedAt,
  });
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
  const candidate = await recordIngestionCandidate(await within(tx), {
    runId: run.id,
    attemptId: stored.id,
    festivalSlug,
    sourceYear: match.baseline.year,
    supersedesId: previous?.id,
    result,
  });

  if (status === "REVIEW") {
    await finishIngestionRun(await within(tx), run.id, endedAt);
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
    ? await publishLockedProgramCandidate(await within(tx), {
        attemptId: stored.id,
        captureId,
        editionId: attempt.editionId,
        result,
        sourceCommit,
        notificationEvents: plan.notificationEvents,
      })
    : null;
  // The plan accepts only facts that are approved already, so this moves nothing but their check date.
  const facts = editionFactsIn(result.candidate);
  const { fetchedAt: observedAt } = result.candidate;
  if (
    facts &&
    (await publishAgentEditionFacts(await within(tx), {
      ...facts,
      sourceId: candidate.id,
      observedAt,
      evidence: {},
    }))
  )
    throw new Error("A renewal cannot change approved facts");
  const completion = {
    id: attempt.sourceId,
    owner: worker.owner,
    updatedAt: worker.updatedAt,
    now: endedAt,
    outcome: "success" as const,
  };
  const pin = {
    sourceId: attempt.sourceId,
    revision: attempt.revision,
    generation: attempt.generation,
    attemptId: attempt.id,
  };
  const completed = earlyRequestId
    ? await completeEarlyObservation(tx, earlyRequestId, completion, pin)
    : await completeRecipeSourceLease(tx, completion, pin, undefined, adminRefresh?.nextRunAt);
  if (!completed) throw new Error("Native ingestion candidate lost its source lease");
  await recordConfirmedDates(await within(tx), match.baseline, result.candidate, (field) => {
    const item = result.candidate.evidence.find((evidence) => evidence.field === field);
    if (!item?.excerpt) return;
    return { observedAt: item.observedAt, urls: [item.sourceUrl, entryUrl] };
  });
  await finishIngestionRun(await within(tx), run.id, endedAt);
  await recordProgramCandidateAcknowledgement(await within(tx), {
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
