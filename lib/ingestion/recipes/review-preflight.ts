import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  hasStoredVerificationChild,
  reviewsPageSequenceRoster,
} from "../recipe-program/stored-verification.ts";
import { importedEditionWhere } from "../../catalog/new-edition.ts";
import { catalogueContextMatches, readRecipeCatalogueContext } from "./catalogue-context.ts";
import {
  RECIPE_WORKER_LABEL,
  readProgramCaptureEvidence,
  type CaptureAttempt,
} from "./capture-store.ts";
import {
  isDirectRecipeSource,
  RecipeAdministratorRequiredError,
  requireRecipeAdministrator,
  validateStoredRecipeDraft,
} from "./drafts.ts";
import { readProgramCandidateApproval } from "./program-candidate-receipt.ts";
import { planProgramCandidate, programReviewPolicy } from "./program-candidate-plan.ts";
import {
  programReviewPreview,
  readSealedProgramDateObservation,
} from "./program-review-preview.ts";
import {
  matchesProgramSourceAuthority,
  readProgramSelectionProof,
  readProgramSelectionSource,
} from "./program-selection.ts";
import { projectDateReview } from "./review-date-plan.ts";
import { readDateReviewApproval } from "./review-date-receipt.ts";
import { verifyScopedLineupInterval } from "./review-lineup-scope.ts";
import { reconcileSealedRecipeReview } from "./review-observations.ts";
import {
  matchRecipeRejectionReceipt,
  matchesRecipeStagingAudit,
  readRecipeApproval,
  readRecipeRejectionReceipt,
  readRecipeSupersession,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
} from "./review-receipt.ts";
import { recipeEntryFetchUrl } from "./schema.ts";
import { readSealedRecipeManifest } from "./sealed-replay.ts";
import { within } from "../../transaction-bridge.ts";

type ReviewBlocker =
  | "replayUnavailable"
  | "missingBaseline"
  | "attemptNotCurrent"
  | "catalogueChanged"
  | "lineupPageMismatch"
  | "lineupAcquisitionUnproven"
  | "programCandidateOutOfScope"
  | "programCaptureMismatch"
  | "programLineupUnproven"
  | "programCandidateEvidenceUnproven"
  | "candidateApplicationPending"
  | "programDateIntervalUnproven"
  | "dateAcquisitionUnproven"
  | "dateSourceMismatch"
  | "dateSourceScopeIncomplete"
  | "dateApplicationPending"
  | "recipeEditionDatesUnproven"
  | "recipeEditionDatesMismatch"
  | "captureExpired";

async function databaseTime(tx: Prisma.TransactionClient) {
  // The pg adapter normalizes timestamp results to UTC; convert the DB clock first.
  const [row] = await tx.$queryRaw<
    [{ now: Date }]
  >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  return row.now;
}

type ReviewKey = { id: string; actorId: string };
type WorkerReviewKey = { id: string; worker: CaptureAttempt };
type ReviewScope =
  "staging" | "decision" | "application" | "dateApplication" | "candidateApplication";

async function replayProgramReview(
  tx: Prisma.TransactionClient,
  request: ReviewKey | WorkerReviewKey,
  now: string,
) {
  const capture = await readProgramCaptureEvidence(await within(tx), request, now);
  if (capture.status !== "verified") return capture;
  const { attempt } = capture;
  const { binding, recipe, editionId } = capture.draft;
  const draft = validateStoredRecipeDraft(binding, recipe, attempt.revision);
  if (draft.programSha256 !== capture.programSha256) return { status: "invalid" as const };

  const selection = await readProgramSelectionProof(
    await within(tx),
    attempt.sourceId,
    { ...draft, editionId },
    attempt.generation,
  );
  if (!selection) return { status: "blocked" as const, reason: "attemptNotCurrent" as const };
  const { authority } = selection;
  if ("authorityAuditId" in selection) {
    const source = await readProgramSelectionSource(await within(tx), attempt.sourceId, {
      ...draft,
      editionId,
    });
    if (
      !source ||
      !(await matchesProgramSourceAuthority(
        await within(tx),
        source,
        selection.authorityAuditId,
        authority,
      ))
    )
      return { status: "blocked" as const, reason: "dateSourceScopeIncomplete" as const };
  }
  const baseline = attempt.catalogueContext;
  const projected = programReviewPreview(
    draft,
    capture.captures,
    capture.programResult,
    authority,
    baseline,
    capture.verificationResult,
    capture.chainProof,
  );
  if (projected.status === "blocked") return projected;
  if (
    projected.programCandidate &&
    (capture.programOutcome.status !== "candidate" ||
      capture.programOutcome.diagnostic !== projected.diagnostic)
  )
    return { status: "invalid" as const };
  const { preview } = projected;
  if (
    "cardWitness" in authority &&
    (capture.programOutcome.status !== "lineupCards" ||
      preview.observations.lineup?.interval.selector !==
        (capture.programOutcome.dateSelector ??
          authority.cardPair.recipe.steps[0].lineupCardInterval.dateSelector))
  )
    return { status: "blocked" as const, reason: "programLineupUnproven" as const };
  if (baseline && baseline.year !== preview.editionYear) return { status: "invalid" as const };
  return {
    status: "replayed" as const,
    preview,
    authority,
    dateObservation: projected.dateObservation,
    programCandidate: projected.programCandidate,
    announcementInterval: projected.announcementInterval,
    creationEvidence: projected.creationEvidence,
    sourceCredits: projected.sourceCredits,
    programDiagnostic: projected.diagnostic,
    programEntryFetchUrl: recipeEntryFetchUrl(draft.binding),
    dateWitnesses: projected.dateWitnesses,
    attempt,
  };
}

async function checkRecipeReviewInput<Match extends "apparentMatch" | "stagingMatch">(
  tx: Prisma.TransactionClient,
  request: ReviewKey | WorkerReviewKey,
  matched: Match,
  scope: ReviewScope = "staging",
) {
  const lock = matched === "stagingMatch";
  const application =
    scope === "application" || scope === "dateApplication" || scope === "candidateApplication";
  const blocked = (reason: ReviewBlocker) => ({ status: "blocked" as const, reason });
  const now = await databaseTime(tx);
  const worker = "worker" in request ? request.worker : null;
  const run = await tx.importerRecipeCaptureRun.findUnique({
    where: { id: request.id },
    select: {
      expiresAt: true,
      manifestSha256: true,
      manifest: true,
      recordedBy: true,
    },
  });
  const replay = await replayProgramReview(tx, request, now.toISOString());
  if (replay.status === "blocked") return replay;
  if (replay.status !== "replayed" || !run) {
    return blocked(
      replay.status === "unavailable" && replay.reason === "expired"
        ? "captureExpired"
        : "replayUnavailable",
    );
  }
  const { attempt, preview, authority, dateObservation, programCandidate } = replay;
  const baseline = attempt.catalogueContext;
  // Versions 1 and 2 lack catalogue facts. Do not silently fill that gap with current data.
  if (!baseline || baseline.version === 1 || baseline.version === 2)
    return blocked("missingBaseline");
  if (worker && worker.updatedAt.toISOString() !== attempt.claimedAt)
    return blocked("attemptNotCurrent");
  const [entry] = preview.documents;
  if (scope === "candidateApplication" && !programCandidate)
    return blocked("candidateApplicationPending");
  if (programCandidate) {
    if (application && scope !== "candidateApplication")
      return blocked("candidateApplicationPending");
    if (baseline.version !== 4 && baseline.version !== 5) return blocked("missingBaseline");
    if (scope === "staging" && !worker) return blocked("attemptNotCurrent");
  }
  const scopedLineup = !("profile" in authority) && authority.allowedFields[0] === "lineup";
  if (scope === "dateApplication" && !dateObservation) return blocked("dateAcquisitionUnproven");
  let datePlan;
  if (dateObservation) {
    if (scope === "application") return blocked("dateApplicationPending");
    if (baseline.version !== 4) return blocked("missingBaseline");
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    if (
      run.recordedBy !== RECIPE_WORKER_LABEL ||
      (lock && scope === "staging" && !worker) ||
      !isDeepStrictEqual(readSealedProgramDateObservation(manifest), dateObservation)
    )
      return blocked("dateAcquisitionUnproven");
    const projected = projectDateReview(dateObservation, entry.url, baseline);
    if (projected.status === "blocked") return projected;
    datePlan = projected;
  }
  const lineup = preview.observations.lineup;
  if (scopedLineup) {
    if (baseline.version !== 3) return blocked("missingBaseline");
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    if (
      !manifest ||
      run.recordedBy !== RECIPE_WORKER_LABEL ||
      (lock && scope === "staging" && !worker) ||
      manifest.documents.length !== 1 ||
      preview.documents.length !== 1
    ) {
      return blocked("lineupAcquisitionUnproven");
    }
    // The sealed manifest parser requires both transport URLs to equal the document URL
    // and rejects any redirect. This also ties the locator to the same body.
    const [document] = manifest.documents;
    if (
      document.format !== "html" ||
      document.url !== entry.url ||
      document.sha256 !== lineup?.evidence.documentSha256 ||
      document.observedAt !== lineup.evidence.observedAt
    )
      return blocked("lineupAcquisitionUnproven");
  }
  if (lock) {
    // Match activation and claim ordering. Concurrent selection or source changes
    // after the transaction snapshot abort rather than authorizing stale evidence.
    const [selection] = await tx.$queryRaw<{ sourceId: string }[]>`
      SELECT "sourceId" FROM "ImporterRecipeActivation"
      WHERE "sourceId" = ${attempt.sourceId} AND revision = ${attempt.revision}
        AND generation = ${attempt.generation}
      FOR SHARE
    `;
    if (!selection) return blocked("attemptNotCurrent");
    const [binding] = await tx.$queryRaw<{ id: string }[]>`
      SELECT source.id FROM "FestivalSource" source
      JOIN "FestivalEdition" edition ON edition.id = source."editionId"
      WHERE source.id = ${attempt.sourceId} AND edition.id = ${attempt.editionId}
      FOR SHARE OF source
      ${application ? Prisma.sql`FOR UPDATE OF edition` : Prisma.sql`FOR SHARE OF edition`}
    `;
    if (!binding) return blocked("attemptNotCurrent");
  }
  const liveClaim = {
    updatedAt: new Date(attempt.claimedAt),
    leaseRecipeAttemptId: attempt.id,
    leaseRecipeRevision: attempt.revision,
    leaseRecipeGeneration: attempt.generation,
    leaseOwner: worker ? worker.owner : { not: null },
  };
  const completedClaim = {
    reviewPinId: attempt.id,
    leaseOwner: null,
    leaseExpiresAt: null,
    leaseRecipeAttemptId: null,
    leaseRecipeRevision: null,
    leaseRecipeGeneration: null,
  };
  const source = await tx.festivalSource.findFirst({
    where: {
      id: attempt.sourceId,
      url: entry.url,
      editionId: attempt.editionId,
      editionYear: baseline.year,
      festivalId: baseline.festivalId,
      festivalSlug: authority.festivalSlug,
      edition: { is: { ...importedEditionWhere, year: baseline.year } },
      enabled: true,
      configurationBackfilledAt: { not: null },
      // Deprecation controls probe cadence, not the applicability of the exact
      // probe or of supported evidence from a completed partial probe.
      OR:
        scope === "staging"
          ? [liveClaim]
          : application
            ? [completedClaim]
            : [liveClaim, completedClaim],
      recipeActivation: { is: { revision: attempt.revision, generation: attempt.generation } },
    },
    select: {
      leaseExpiresAt: true,
      leaseOwner: true,
      festivalSlug: true,
      reviewPinId: true,
      updatedAt: true,
      lastAttemptAt: true,
      fetchUrl: true,
      followLinkPattern: true,
      requestHeaders: true,
      parserKey: true,
      strategies: true,
    },
  });
  if (!source) return blocked("attemptNotCurrent");
  if (scopedLineup && !isDirectRecipeSource(source)) return blocked("lineupPageMismatch");
  if (datePlan && !isDirectRecipeSource(source)) return blocked("dateSourceMismatch");
  const completed =
    scope !== "staging" &&
    source.leaseOwner === null &&
    source.reviewPinId === attempt.id &&
    source.leaseExpiresAt === null &&
    source.lastAttemptAt?.getTime() === source.updatedAt.getTime();
  const current = await readRecipeCatalogueContext(
    await within(tx),
    attempt.editionId,
    baseline.version,
  );
  let scopedLineupMatch;
  if (scopedLineup) {
    const pinned = verifyScopedLineupInterval(lineup, entry.url, baseline);
    if (pinned.status === "blocked")
      return { ...blocked(pinned.reason), collectionOutcome: "parser_error" as const };
    const live = verifyScopedLineupInterval(lineup, entry.url, current);
    if (live.status === "blocked") return blocked(live.reason);
    scopedLineupMatch = {
      reviewScope: "scopedLineupAdditions" as const,
      lineupInterval: pinned.interval,
      ...("artistPathPrefix" in authority && { lineupCoverage: "partial" as const }),
    };
  }
  if (!catalogueContextMatches(current, baseline)) return blocked("catalogueChanged");
  const { expiresAt, manifestSha256 } = run;
  const checkedAt = await databaseTime(tx);
  if (expiresAt <= checkedAt) return blocked("captureExpired");
  if (!completed && (application || !source.leaseExpiresAt || source.leaseExpiresAt <= checkedAt))
    return blocked("attemptNotCurrent");
  const storedVerification =
    "profile" in authority ? authority.evidenceAuthority.storedVerification : undefined;
  return {
    status: matched,
    checkedAt: checkedAt.toISOString(),
    completedAt: completed ? source.lastAttemptAt?.toISOString() : undefined,
    captureId: request.id,
    festivalSlug: source.festivalSlug,
    entryUrl: entry.url,
    manifestSha256,
    attempt,
    baseline,
    preview,
    ...(programCandidate && {
      programCandidate,
      ...(storedVerification?.completeCandidate && { programCompleteCandidate: true as const }),
      ...programReviewPolicy(storedVerification, baseline, programCandidate, replay),
      ...((storedVerification?.reviewRosterAdditions ||
        storedVerification?.partialAnnouncement) && {
        programReviewRosterAdditions: true as const,
      }),
      ...(reviewsPageSequenceRoster(storedVerification) && {
        programReviewPageSequenceRoster: true as const,
      }),
      programDiagnostic: replay.programDiagnostic,
      programRequiredHtml:
        !storedVerification?.completeCandidate?.optionalHtml &&
        hasStoredVerificationChild(storedVerification),
      programEntryFetchUrl: replay.programEntryFetchUrl,
    }),
    ...(datePlan && { datePlan }),
    ...(replay.dateWitnesses && { dateWitnesses: replay.dateWitnesses }),
    ...scopedLineupMatch,
  };
}

export function inReviewSnapshot<T>(
  db: PrismaClient,
  read: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return read(tx);
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

/** Read the disposition of one staged recipe candidate without returning captured documents. */
export async function inspectStagedRecipeReview(
  db: PrismaClient,
  { candidateId, actorId }: { candidateId: string; actorId: string },
) {
  return inReviewSnapshot(db, async (tx) => {
    await requireRecipeAdministrator(await within(tx), actorId);
    const candidate = await readStagedRecipeDecisionCandidate(await within(tx), candidateId);
    const capture = candidate?.attempt.recipeCapture;
    if (!candidate || !capture) return { status: "notFound" as const };
    const { id: captureId, manifestSha256 } = capture;
    if (candidate.reviewState === "APPROVED" || candidate.reviewState === "PUBLISHED") {
      const approval = await readRecipeApproval(await within(tx), candidateId);
      if (approval.status === "missing") {
        const dates = await readDateReviewApproval(tx, candidateId);
        if (dates.status === "approved") {
          const { auditId, publicationId, reviewedAt, observation, changes } = dates;
          return {
            status: "approved" as const,
            captureId,
            manifestSha256,
            auditId,
            publicationId,
            reviewedAt,
            dateObservation: observation,
            dateChanges: changes,
          };
        }
        if (dates.status === "invalid") return { status: "invalid" as const };
        const program = await readProgramCandidateApproval(tx, candidateId);
        if (program.status === "approved") {
          const { auditId, publicationId, reviewedAt } = program;
          return {
            status: "approved" as const,
            captureId,
            manifestSha256,
            auditId,
            publicationId,
            reviewedAt,
          };
        }
        if (program.status === "invalid") return { status: "invalid" as const };
      }
      if (approval.status !== "approved") return { status: "invalid" as const };
      const { auditId, publicationId, reviewedAt, intent, organizerEvidence, changes } = approval;
      return {
        status: "approved" as const,
        captureId,
        manifestSha256,
        auditId,
        publicationId,
        reviewedAt,
        ...("name" in intent && { name: intent.name }),
        ...("artists" in intent && { artists: intent.artists }),
        ...(organizerEvidence && { organizerEvidence }),
        ...(changes && { changes }),
      };
    }
    if (candidate.publishable || candidate.publishedAt) return { status: "invalid" as const };
    if (candidate.reviewState === "REJECTED") {
      const receipt = await readRecipeRejectionReceipt(await within(tx), candidateId);
      const rejection = matchRecipeRejectionReceipt(candidate, receipt);
      if (!rejection) return { status: "invalid" as const };
      return { status: "rejected" as const, captureId, manifestSha256, ...rejection };
    }
    if (candidate.reviewState === "SUPERSEDED") {
      const supersession = await readRecipeSupersession(await within(tx), candidateId, candidate);
      return supersession.status === "superseded"
        ? { status: "superseded" as const, captureId, manifestSha256, ...supersession.receipt }
        : { status: "invalid" as const };
    }
    if (
      candidate.reviewState !== "PENDING" ||
      candidate.reviewedAt ||
      candidate.reviewActor !== null
    ) {
      return { status: "invalid" as const };
    }
    const lineage = recipeCandidateLineage(candidate);
    if (lineage) {
      const selection = await tx.importerRecipeActivation.findUnique({
        where: { sourceId: lineage.sourceId, generation: { gt: lineage.generation } },
        select: { generation: true },
      });
      if (selection) {
        const validStage = await matchesRecipeStagingAudit(await within(tx), candidateId, lineage);
        return {
          status: "pendingBlocked" as const,
          captureId,
          reason: "attemptNotCurrent" as const,
          ...(validStage && {
            supersession: { ...lineage, expectedGeneration: selection.generation },
          }),
        };
      }
    }
    const match = await checkRecipeReviewInput(
      tx,
      { id: captureId, actorId },
      "apparentMatch",
      "decision",
    );
    const candidatePlan =
      match.status !== "blocked" &&
      match.programCandidate &&
      (match.baseline.version === 4 || match.baseline.version === 5)
        ? await planProgramCandidate(
            await within(tx),
            match.baseline,
            match.programCandidate,
            match.programCandidatePolicy ?? match.programReviewOnly,
            candidate.attempt.run.trigger === "MANUAL" ? "adminRefresh" : undefined,
            match,
          )
        : undefined;
    return match.status === "blocked"
      ? { status: "pendingBlocked" as const, captureId, reason: match.reason }
      : {
          status: "pendingMatch" as const,
          captureId,
          manifestSha256: match.manifestSha256,
          observationPreview: reconcileSealedRecipeReview(match),
          ...(match.preview.lineupPage && { lineupPage: match.preview.lineupPage }),
          ...(candidatePlan?.status === "planned" && { programCandidate: candidatePlan.result }),
          ...(match.datePlan && { dateObservation: match.datePlan.observation }),
          ...(match.reviewScope && {
            reviewScope: match.reviewScope,
            lineupInterval: match.lineupInterval,
          }),
        };
  });
}

export async function lockRecipeReviewAdministrator(tx: Prisma.TransactionClient, actorId: string) {
  const [administrator] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "User" WHERE id = ${actorId} AND role = 'ADMIN' FOR SHARE
  `;
  if (!administrator)
    throw new RecipeAdministratorRequiredError("Recipe review requires an administrator");
}

/**
 * Revalidate in the serializable transaction before taking any source or catalogue locks.
 * Application uses the stricter completed-only fence; its caller must also lock and verify
 * the exact candidate through lockCompletedRecipeCandidate.
 */
export async function lockRecipeReviewInput(
  tx: Prisma.TransactionClient,
  key: ReviewKey | WorkerReviewKey,
  scope: ReviewScope = "staging",
) {
  const [settings] = await tx.$queryRaw<{ isolation: string }[]>`
    SELECT current_setting('transaction_isolation') AS isolation
  `;
  if (settings?.isolation !== "serializable") {
    throw new Error("Recipe review requires a serializable transaction");
  }
  if ("actorId" in key) await lockRecipeReviewAdministrator(tx, key.actorId);
  return checkRecipeReviewInput(tx, key, "stagingMatch", scope);
}

/**
 * Start approval/application only from a completed, unchanged, pending candidate.
 * Read the evidence from the sealed replay, never from mutable candidate fields.
 * This is a transaction-local precondition, not a decision or a receipt.
 */
export async function lockCompletedRecipeCandidate(
  tx: Prisma.TransactionClient,
  {
    candidateId,
    captureId,
    manifestSha256,
    actorId,
    profile,
  }: {
    candidateId: string;
    captureId: string;
    manifestSha256: string;
    actorId: string;
    profile?: "dates" | "candidate";
  },
) {
  const match = await lockRecipeReviewInput(
    tx,
    { id: captureId, actorId },
    profile === "dates"
      ? "dateApplication"
      : profile === "candidate"
        ? "candidateApplication"
        : "application",
  );
  if (match.status !== "stagingMatch") return match;
  const blocked = (reason: "captureMismatch" | "candidateNotPending" | "stagingMismatch") => ({
    status: "blocked" as const,
    reason,
  });
  if (match.manifestSha256 !== manifestSha256) return blocked("captureMismatch");

  // Source and edition are locked first, in worker order. This locks the exact
  // candidate before checking the audit or handing control to the apply code.
  const [candidate] = await tx.$queryRaw<{ id: string }[]>`
    SELECT candidate.id
    FROM "IngestionCandidate" candidate
    JOIN "IngestionAttempt" attempt ON attempt.id = candidate."attemptId"
    WHERE candidate.id = ${candidateId}
      AND attempt."recipeCaptureId" = ${captureId} AND attempt.status = 'REVIEW'
      AND attempt."runId" = candidate."runId" AND attempt."requestedUrl" = ${match.entryUrl}
      AND candidate."festivalSlug" = ${match.festivalSlug}
      AND attempt."festivalSlug" = candidate."festivalSlug"
      AND candidate."sourceYear" = ${match.preview.editionYear}
      AND candidate."reviewState" = 'PENDING' AND candidate.publishable = false
      AND candidate."reviewActor" IS NULL AND candidate."reviewedAt" IS NULL AND candidate."publishedAt" IS NULL
    FOR UPDATE OF candidate
  `;
  if (!candidate) return blocked("candidateNotPending");
  if (
    !(await matchesRecipeStagingAudit(await within(tx), candidateId, {
      captureId,
      attemptPinId: match.attempt.id,
      manifestSha256,
    }))
  ) {
    return blocked("stagingMismatch");
  }
  // Checking the clock again matters if a competing decision held the row.
  const { expiresAt } = await tx.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: captureId },
    select: { expiresAt: true },
  });
  const checkedAt = await databaseTime(tx);
  if (expiresAt <= checkedAt)
    return { status: "blocked" as const, reason: "captureExpired" as const };
  return {
    ...match,
    status: "applicationMatch" as const,
    candidateId,
    checkedAt: checkedAt.toISOString(),
    observationPreview: reconcileSealedRecipeReview(match),
  };
}
