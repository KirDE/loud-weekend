import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  hasStoredVerificationChild,
  reviewsDatedAnnouncement,
  reviewsPageSequenceRoster,
  reviewsUndatedAnnouncement,
} from "../recipe-program/stored-verification.ts";
import { readArchiveEventHold, type ArchiveEventCase } from "./archive-event-hold.ts";
import {
  archiveEpisodeEventId,
  archiveReviewEvidence,
  readArchiveEpisodeCandidate,
  readArchiveReviewEpisode,
} from "./archive-review-episode.ts";
import { compareRecipeCatalogue } from "./catalogue-comparison.ts";
import { catalogueContextMatches, readRecipeCatalogueContext } from "./catalogue-context.ts";
import {
  RECIPE_WORKER_LABEL,
  readProgramCaptureEvidence,
  readWorkerRecipeCaptures,
  replayStoredRecipeCaptures,
  type CaptureAttempt,
} from "./capture-store.ts";
import {
  isArchiveWatchSource,
  isDirectRecipeSource,
  RecipeAdministratorRequiredError,
  requireRecipeAdministrator,
  validateStoredRecipeDraft,
} from "./drafts.ts";
import { readProgramCandidateApproval } from "./program-candidate-receipt.ts";
import { planProgramCandidate } from "./program-candidate-plan.ts";
import {
  programReviewPreview,
  readSealedProgramDateObservation,
} from "./program-review-preview.ts";
import {
  matchesProgramSourceAuthority,
  readProgramSelectionProof,
  readProgramSelectionSource,
} from "./program-selection.ts";
import { recipeCollectionOutcome } from "./replay.ts";
import { projectDateReview } from "./review-date-plan.ts";
import { readDateReviewApproval } from "./review-date-receipt.ts";
import { verifyScopedLineupInterval } from "./review-lineup-scope.ts";
import { readLinkedAdmissionApproval } from "./review-linked-admission-receipt.ts";
import { reconcileSealedRecipeReview } from "./review-observations.ts";
import { organizerIntervalBlocker } from "./review-organizer-plan.ts";
import {
  matchRecipeRejectionReceipt,
  matchesRecipeStagingAudit,
  readRecipeApproval,
  readRecipeRejectionReceipt,
  readRecipeSupersession,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
} from "./review-receipt.ts";
import { importerRecipe, recipeEntryFetchUrl, scopedLineupProfile } from "./schema.ts";
import { readSealedRecipeManifest } from "./sealed-replay.ts";

type ReviewBlocker =
  | "replayUnavailable"
  | "missingBaseline"
  | "incompleteCollection"
  | "attemptNotCurrent"
  | "catalogueChanged"
  | "organizerPageMismatch"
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
  | "admissionAcquisitionUnproven"
  | "admissionSourceMismatch"
  | "admissionApplicationPending"
  | "archiveObservationOnly"
  | "archiveAcquisitionUnproven"
  | "archiveSourceMismatch"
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
  | "staging"
  | "decision"
  | "application"
  | "admissionApplication"
  | "dateApplication"
  | "candidateApplication";

async function replayProgramReview(
  tx: Prisma.TransactionClient,
  request: ReviewKey | WorkerReviewKey,
  now: string,
) {
  const capture = await readProgramCaptureEvidence(tx, request, now);
  if (capture.status !== "verified") return capture;
  const { attempt } = capture;
  const { binding, recipe, editionId } = capture.draft;
  const draft = validateStoredRecipeDraft(binding, recipe, attempt.revision);
  if (draft.kind !== "program" || draft.programSha256 !== capture.programSha256)
    return { status: "invalid" as const };

  const selection = await readProgramSelectionProof(
    tx,
    attempt.sourceId,
    { ...draft, editionId },
    attempt.generation,
  );
  if (!selection) return { status: "blocked" as const, reason: "attemptNotCurrent" as const };
  const { authority } = selection;
  if ("authorityAuditId" in selection) {
    const source = await readProgramSelectionSource(tx, attempt.sourceId, { ...draft, editionId });
    if (
      !source ||
      !(await matchesProgramSourceAuthority(tx, source, selection.authorityAuditId, authority))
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
      preview.observations.lineup?.interval?.selector !==
        (capture.programOutcome.dateSelector ??
          authority.cardPair.recipe.steps[0].lineupCardInterval?.dateSelector))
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
    acquisitionFailures: undefined,
    attempt: {
      ...attempt,
      comparison: baseline ? compareRecipeCatalogue(preview.observations, baseline) : null,
    },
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
    scope === "application" ||
    scope === "admissionApplication" ||
    scope === "dateApplication" ||
    scope === "candidateApplication";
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
      draft: { select: { recipe: true } },
    },
  });
  const manifest = run?.manifest;
  const isProgram =
    !!manifest && typeof manifest === "object" && "version" in manifest && manifest.version === 3;
  const programReplay = isProgram
    ? await replayProgramReview(tx, request, now.toISOString())
    : undefined;
  const replay =
    programReplay ??
    ("worker" in request
      ? await readWorkerRecipeCaptures(tx, request.id, request.worker, now.toISOString())
      : await replayStoredRecipeCaptures(tx, request, now.toISOString()));
  if (replay.status === "blocked") return replay;
  if (replay.status !== "replayed" || !run) {
    return blocked(
      replay.status === "unavailable" && replay.reason === "expired"
        ? "captureExpired"
        : "replayUnavailable",
    );
  }
  const { attempt, preview, acquisitionFailures } = replay;
  const baseline = attempt?.catalogueContext;
  // Version 1 lacks artist aliases. Do not silently fill that gap with current data.
  if (!attempt || !baseline || baseline.version === 1 || (application && baseline.version === 2))
    return blocked("missingBaseline");
  if (worker && worker.updatedAt.toISOString() !== attempt.claimedAt)
    return blocked("attemptNotCurrent");
  const entry = preview.documents[0]; // The registered entry is always the first, required step.
  if (!entry || !preview.requiredCollectionComplete) {
    return {
      ...blocked("incompleteCollection"),
      collectionOutcome: recipeCollectionOutcome(preview.steps),
    };
  }
  const recipe = importerRecipe.safeParse(run.draft.recipe);
  const authority = programReplay?.status === "replayed" ? programReplay.authority : undefined;
  const dateObservation =
    programReplay?.status === "replayed" ? programReplay.dateObservation : undefined;
  const programCandidate =
    programReplay?.status === "replayed" ? programReplay.programCandidate : undefined;
  if (!recipe.success && !authority) return blocked("replayUnavailable");
  if (scope === "candidateApplication" && !programCandidate)
    return blocked("candidateApplicationPending");
  if (programCandidate) {
    if (application && scope !== "candidateApplication")
      return blocked("candidateApplicationPending");
    if (baseline.version !== 4 && baseline.version !== 5) return blocked("missingBaseline");
    if (scope === "staging" && !worker) return blocked("attemptNotCurrent");
  }
  const scopedLineup =
    authority && !("profile" in authority) && authority.allowedFields[0] === "lineup"
      ? {
          reviewPolicy: "additive" as const,
          ...("artistPathPrefix" in authority && { coverage: "partial" as const }),
        }
      : recipe.success
        ? scopedLineupProfile(recipe.data.steps[0])
        : undefined;
  const archiveRecipe = recipe.data?.steps[0].archiveWatch;
  let archiveWatch;
  let archiveEvidenceSha256;
  let archiveEntryFetchUrl;
  if (archiveRecipe) {
    if (application) return blocked("archiveObservationOnly");
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    if (
      manifest?.version !== 2 ||
      !manifest.archiveWatch ||
      manifest.documents.length !== 1 ||
      manifest.documents[0].sha256 !== entry.documentSha256 ||
      run.recordedBy !== RECIPE_WORKER_LABEL ||
      (scope === "staging" && !worker)
    )
      return blocked("archiveAcquisitionUnproven");
    archiveWatch = manifest.archiveWatch;
    archiveEntryFetchUrl = manifest.documents[0].acquisition.finalUrl;
    archiveEvidenceSha256 = archiveReviewEvidence(manifest, entry.url);
    if (archiveWatch.outcome === "review" && !archiveEvidenceSha256)
      return blocked("archiveAcquisitionUnproven");
  }
  const linkedAdmission = recipe.data?.linkedAdmission;
  if (scope === "admissionApplication" && !linkedAdmission)
    return blocked("admissionAcquisitionUnproven");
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
  let admissionObservation;
  if (linkedAdmission) {
    if (scope === "application") return blocked("admissionApplicationPending");
    if (baseline.version !== 4) return blocked("missingBaseline");
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    admissionObservation = manifest?.version === 2 ? manifest.linkedAdmission : undefined;
    if (
      run.recordedBy !== RECIPE_WORKER_LABEL ||
      (scope === "staging" && !worker) ||
      !admissionObservation?.homepage ||
      !admissionObservation.link ||
      manifest?.documents.length !== preview.documents.length
    ) {
      return blocked("admissionAcquisitionUnproven");
    }
  }
  const lineup = preview.observations.lineup;
  if (scopedLineup) {
    if (baseline.version !== 3) return blocked("missingBaseline");
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    if (
      manifest?.version !== (authority ? 3 : 2) ||
      run.recordedBy !== RECIPE_WORKER_LABEL ||
      (authority && lock && scope === "staging" && !worker) ||
      manifest.documents.length !== 1 ||
      preview.documents.length !== 1
    ) {
      return blocked("lineupAcquisitionUnproven");
    }
    // The sealed v2 parser requires both transport URLs to equal the document URL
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
      ...(authority && { festivalSlug: authority.festivalSlug }),
      edition: { is: { recordState: "CURRENT", year: baseline.year } },
      enabled: true,
      configurationBackfilledAt: { not: null },
      // Deprecation controls probe cadence, not the applicability of the exact
      // probe or of supported evidence from a completed partial probe.
      OR:
        scope === "staging"
          ? [liveClaim]
          : application || archiveRecipe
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
  if (archiveRecipe && !isArchiveWatchSource(source)) return blocked("archiveSourceMismatch");
  if (scopedLineup && !isDirectRecipeSource(source)) return blocked("lineupPageMismatch");
  if (linkedAdmission && !isDirectRecipeSource(source)) return blocked("admissionSourceMismatch");
  if (datePlan && !isDirectRecipeSource(source)) return blocked("dateSourceMismatch");
  const completed =
    scope !== "staging" &&
    source.leaseOwner === null &&
    source.reviewPinId === attempt.id &&
    source.leaseExpiresAt === null &&
    source.lastAttemptAt?.getTime() === source.updatedAt.getTime();
  let scopedLineupMatch;
  if (!archiveRecipe) {
    const current = await readRecipeCatalogueContext(
      tx,
      attempt.editionId,
      baseline.version === 2 ? 3 : baseline.version,
    );
    if (scopedLineup) {
      const pinned = verifyScopedLineupInterval(lineup, entry.url, baseline);
      if (pinned.status === "blocked") {
        return { ...blocked(pinned.reason), collectionOutcome: "parser_error" as const };
      }
      const live = verifyScopedLineupInterval(lineup, entry.url, current);
      if (live.status === "blocked") return blocked(live.reason);
      scopedLineupMatch = {
        reviewScope:
          scopedLineup.reviewPolicy === "additive"
            ? ("scopedLineupAdditions" as const)
            : ("scopedLineupNoChange" as const),
        lineupInterval: pinned.interval,
        lineupCoverage:
          "coverage" in scopedLineup && scopedLineup.coverage === "partial"
            ? ("partial" as const)
            : undefined,
      };
    }
    if (!catalogueContextMatches(current, baseline)) return blocked("catalogueChanged");
  }
  const organizer = preview.observations.organizerName;
  if (organizer?.interval) {
    const reason = organizerIntervalBlocker(
      organizer,
      entry.url,
      baseline.startDate,
      baseline.endDate,
    );
    if (reason) return { ...blocked(reason), collectionOutcome: "parser_error" as const };
  }
  const { expiresAt, manifestSha256 } = run;
  const checkedAt = await databaseTime(tx);
  if (expiresAt <= checkedAt) return blocked("captureExpired");
  if (!completed && (application || !source.leaseExpiresAt || source.leaseExpiresAt <= checkedAt))
    return blocked("attemptNotCurrent");
  const storedVerification =
    authority && "profile" in authority
      ? authority.evidenceAuthority.storedVerification
      : undefined;
  const navigationChange =
    storedVerification?.completeCandidate?.optionalHtml &&
    (baseline.version === 4 || baseline.version === 5) &&
    programCandidate &&
    "ticketsUrl" in programCandidate &&
    programCandidate.ticketsUrl !== undefined &&
    programCandidate.ticketsUrl !== baseline.tickets.ticketsUrl &&
    !("ticketSupplement" in programCandidate && programCandidate.ticketSupplement);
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
    acquisitionFailures,
    ...(archiveWatch && { archiveWatch, archiveEntryFetchUrl }),
    ...(archiveEvidenceSha256 && { archiveEvidenceSha256 }),
    admissionObservation,
    ...(programCandidate && {
      programCandidate,
      ...(storedVerification?.completeCandidate && { programCompleteCandidate: true as const }),
      ...((storedVerification?.reviewOnly || navigationChange || "camping" in programCandidate) && {
        programReviewOnly: true as const,
      }),
      ...((storedVerification?.reviewRosterAdditions ||
        storedVerification?.partialAnnouncement) && {
        programReviewRosterAdditions: true as const,
      }),
      ...(storedVerification?.reviewLineupChanges && {
        programReviewLineupChanges: true as const,
      }),
      ...(reviewsPageSequenceRoster(storedVerification) && {
        programReviewPageSequenceRoster: true as const,
      }),
      ...(reviewsDatedAnnouncement(storedVerification) && {
        programCandidatePolicy: "datedAnnouncement" as const,
      }),
      ...(reviewsUndatedAnnouncement(storedVerification) && {
        programCandidatePolicy: {
          sourceCredits:
            programReplay?.status === "replayed" ? (programReplay.sourceCredits ?? []) : [],
        },
      }),
      ...(storedVerification?.partialAnnouncement &&
        programReplay?.status === "replayed" && {
          programCandidatePolicy: {
            announcementInterval: programReplay.announcementInterval ?? null,
            creationEvidence: programReplay.creationEvidence,
          },
        }),
      programDiagnostic: programReplay?.status === "replayed" && programReplay.programDiagnostic,
      programRequiredHtml:
        programReplay?.status === "replayed" &&
        !storedVerification?.completeCandidate?.optionalHtml &&
        "profile" in programReplay.authority &&
        hasStoredVerificationChild(programReplay.authority.evidenceAuthority.storedVerification),
      programEntryFetchUrl:
        programReplay?.status === "replayed" ? programReplay.programEntryFetchUrl : undefined,
    }),
    ...(datePlan && { datePlan }),
    ...(programReplay?.status === "replayed" &&
      programReplay.dateWitnesses && {
        dateWitnesses: programReplay.dateWitnesses,
      }),
    ...scopedLineupMatch,
  };
}

function inReviewSnapshot<T>(db: PrismaClient, read: (tx: Prisma.TransactionClient) => Promise<T>) {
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

/**
 * Assess a retained capture before staging a new recipe candidate. This is a read-only
 * snapshot, not an authorization receipt: any writer must check again in its own transaction.
 */
export async function inspectRecipeReviewInput(db: PrismaClient, key: ReviewKey) {
  const request = { id: key.id, actorId: key.actorId };
  return inReviewSnapshot(db, (tx) => checkRecipeReviewInput(tx, request, "apparentMatch"));
}

/** Resolve a notice to the latest exact candidate for that same archived-evidence episode. */
export function inspectArchiveCase(
  db: PrismaClient,
  request: ArchiveEventCase & { actorId: string },
) {
  return inReviewSnapshot(db, async (tx) => {
    await requireRecipeAdministrator(tx, request.actorId);
    const result = await readArchiveCaseSnapshot(tx, request);
    if (result.status !== "pendingMatch") return result;
    const { episode: _episode, match: _match, ...identity } = result;
    const hold = await readArchiveEventHold(tx, {
      sourceId: request.sourceId,
      eventId: request.eventId,
    });
    return {
      ...identity,
      ...(hold.status === "recorded" && { operatorHoldAuditId: hold.receipt.auditId }),
    };
  });
}

export async function readArchiveCaseSnapshot(
  tx: Prisma.TransactionClient,
  { sourceId, eventId, actorId }: ArchiveEventCase & { actorId: string },
  lock = false,
) {
  const episode = await readArchiveReviewEpisode(tx, sourceId);
  const missing = { status: "notFound" as const };
  if (!episode || archiveEpisodeEventId(episode) !== eventId) return missing;
  const source = await tx.festivalSource.findFirst({
    where: {
      id: sourceId,
      enabled: true,
      configurationBackfilledAt: { not: null },
      editionId: episode.editionId,
      edition: { recordState: "CURRENT" },
      recipeActivation: { is: { generation: episode.generation, revision: episode.revision } },
    },
  });
  if (!source || !isArchiveWatchSource(source)) return missing;
  const candidate = await readArchiveEpisodeCandidate(tx, episode);
  if (!candidate || candidate.attempt.requestedUrl !== source.url) return missing;
  const { candidateId, captureId, manifestSha256 } = episode;
  const identity = { sourceId, eventId, candidateId, captureId, manifestSha256 };
  if (candidate.reviewState === "REJECTED") {
    const receipt = await readRecipeRejectionReceipt(tx, candidateId);
    const rejection = matchRecipeRejectionReceipt(candidate, receipt);
    return rejection ? { status: "rejected" as const, ...identity, ...rejection } : missing;
  }
  const review = { id: captureId, actorId };
  const match = lock
    ? await lockRecipeReviewInput(tx, review, "decision")
    : await checkRecipeReviewInput(tx, review, "apparentMatch", "decision");
  if (match.status === "blocked") {
    return { status: "pendingBlocked" as const, reason: match.reason };
  }
  if (lock) {
    const [pending] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "IngestionCandidate"
      WHERE id = ${candidateId} AND "reviewState" = 'PENDING' AND publishable = false
      AND "reviewedAt" IS NULL AND "reviewActor" IS NULL AND "publishedAt" IS NULL FOR SHARE
    `;
    if (!pending)
      return { status: "pendingBlocked" as const, reason: "candidateNotPending" as const };
  }
  return match.archiveWatch?.outcome === "review" &&
    match.archiveEvidenceSha256 === episode.evidenceSha256 &&
    match.completedAt &&
    match.attempt.id === episode.attemptPinId &&
    match.attempt.generation === episode.generation
    ? {
        status: "pendingMatch" as const,
        ...identity,
        archiveWatch: match.archiveWatch,
        episode,
        match,
      }
    : missing;
}

/** Read the disposition of one staged recipe candidate without returning captured documents. */
export async function inspectStagedRecipeReview(
  db: PrismaClient,
  { candidateId, actorId }: { candidateId: string; actorId: string },
) {
  return inReviewSnapshot(db, async (tx) => {
    await requireRecipeAdministrator(tx, actorId);
    const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
    const capture = candidate?.attempt.recipeCapture;
    if (!candidate || !capture) return { status: "notFound" as const };
    const { id: captureId, manifestSha256 } = capture;
    if (candidate.reviewState === "APPROVED" || candidate.reviewState === "PUBLISHED") {
      const approval = await readRecipeApproval(tx, candidateId, {
        includeOrganizerEvidence: true,
      });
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
        const admission = await readLinkedAdmissionApproval(tx, candidateId);
        if (admission.status === "approved") {
          const { auditId, publicationId, reviewedAt, observation, changes } = admission;
          return {
            status: "approved" as const,
            captureId,
            manifestSha256,
            auditId,
            publicationId,
            reviewedAt,
            organizerEvidence: undefined,
            admissionObservation: observation,
            admissionChanges: changes,
          };
        }
      }
      if (approval.status !== "approved") return { status: "invalid" as const };
      const { auditId, publicationId, reviewedAt, intent, organizerEvidence } = approval;
      return {
        status: "approved" as const,
        captureId,
        manifestSha256,
        auditId,
        publicationId,
        reviewedAt,
        ...("name" in intent ? { name: intent.name } : { artists: intent.artists }),
        ...(organizerEvidence && { organizerEvidence }),
      };
    }
    if (candidate.publishable || candidate.publishedAt) return { status: "invalid" as const };
    if (candidate.reviewState === "REJECTED") {
      const receipt = await readRecipeRejectionReceipt(tx, candidateId);
      const rejection = matchRecipeRejectionReceipt(candidate, receipt);
      if (!rejection) return { status: "invalid" as const };
      return { status: "rejected" as const, captureId, manifestSha256, ...rejection };
    }
    if (candidate.reviewState === "SUPERSEDED") {
      const supersession = await readRecipeSupersession(tx, candidateId, candidate);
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
        const validStage = await matchesRecipeStagingAudit(tx, candidateId, lineage);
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
            tx,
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
          collectionOutcome: recipeCollectionOutcome(match.preview.steps),
          ...(match.admissionObservation && { admissionObservation: match.admissionObservation }),
          ...(match.datePlan && { dateObservation: match.datePlan.observation }),
          ...(match.archiveWatch && { archiveWatch: match.archiveWatch }),
          ...(match.preview.observations.organizerName?.interval && {
            organizerInterval: match.preview.observations.organizerName.interval,
          }),
          ...(match.reviewScope && {
            reviewScope: match.reviewScope,
            lineupInterval: match.lineupInterval,
          }),
          ...(match.acquisitionFailures && { acquisitionFailures: match.acquisitionFailures }),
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
    profile?: "linkedAdmission" | "dates" | "candidate";
  },
) {
  const match = await lockRecipeReviewInput(
    tx,
    { id: captureId, actorId },
    profile === "linkedAdmission"
      ? "admissionApplication"
      : profile === "dates"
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
    !(await matchesRecipeStagingAudit(tx, candidateId, {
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
