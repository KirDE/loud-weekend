import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { isPrismaSerializationConflict } from "../../prisma-errors.ts";
import { jsonDigest } from "../recipes/json-digest.ts";
import { hasStoredVerificationChild } from "./stored-verification.ts";
import { captureTimestamp, sha256Text } from "../recipes/capture.ts";
import {
  readApprovedProgramControl,
  readProgramCaptureEvidence,
  RECIPE_WORKER_LABEL,
} from "../recipes/capture-store.ts";
import {
  RecipeCatalogueContextError,
  readRecipeCatalogueContext,
} from "../recipes/catalogue-context.ts";
import { RecipeNotApplicableError, loadApplicableStoredRecipeDraft } from "../recipes/drafts.ts";
import { readRecipeImportEvent } from "../recipes/import-event.ts";
import { readProgramCandidateApproval } from "../recipes/program-candidate-receipt.ts";
import {
  diagnosticObservationMatches,
  isOrdinaryAdmissionWarning,
  readProgramCandidateAcknowledgement,
} from "../recipes/program-candidate-acknowledgement.ts";
import {
  nativeProgramDocumentCount,
  programCaptureInput,
  requiredProgramHtmlChild,
} from "../recipes/program-captures.ts";
import { readProgramFailureAudit } from "../recipes/program-repair-event.ts";
import { verifyProgramDocuments } from "../recipes/program-review-preview.ts";
import {
  isArchiveProgramScope,
  matchesProgramSourceAuthority,
  programCatalogueVersion,
  programPairSha256,
  readProgramSelectionProof,
  readProgramSelectionSource,
  type ProgramAuthority,
  type StoredProgramDraft,
} from "../recipes/program-selection.ts";
import { readDateReviewApproval } from "../recipes/review-date-receipt.ts";
import { lockRecipeReviewAdministrator } from "../recipes/review-preflight.ts";
import { matchesRecipeStagingAudit } from "../recipes/review-receipt.ts";
import {
  followProgramHtmlChild,
  optionalProgramHtml,
  recipeEntryFetchUrl,
} from "../recipes/schema.ts";
import { readSealedRecipeManifest } from "../recipes/sealed-replay.ts";
import { readRecipeSourceAuthority } from "../recipes/source-authority.ts";
import { readProgramCandidate } from "./candidate-result.ts";
import type { RecipeProgramResult } from "./protocol.ts";
import { within } from "../../transaction-bridge.ts";

export const caseAction = "ingestion.recipe.program-repair.opened";
export const repairActorLabel = "importer-recipe-operator";
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const evidenceRef = z.strictObject({
  attemptPinId: z.uuidv4(),
  captureId: z.uuidv4(),
  manifestSha256: sha256,
  expiresAt: captureTimestamp,
});
const controlRef = evidenceRef.extend({
  attemptPinId: z.uuidv4().nullable(),
  dateApprovalAuditId: z.string().min(1).optional(),
  acknowledgedAt: captureTimestamp.optional(),
});
const caseMetadata = z.strictObject({
  version: z.literal(1),
  sourceId: z.string().min(1),
  editionId: z.string().min(1),
  generation: z.int().positive(),
  revision: z.int().positive(),
  programSha256: sha256,
  pairSha256: sha256,
  failureAuditId: z.string().min(1),
  reason: z.string().min(1).max(80),
  failed: evidenceRef,
  healthy: controlRef,
  sourceSha256: sha256,
});

type Capture = Awaited<ReturnType<typeof readRepairCapture>>;
type VerifiedCapture = NonNullable<Capture>;
type CaseKey = { actorId: string; sourceId: string; failureAuditId: string };
type SourceKey = { actorId: string; sourceId: string };
type CaseMetadata = z.infer<typeof caseMetadata>;

export function repairBlocked<Reason extends string>(reason: Reason) {
  return { status: "blocked" as const, reason };
}

export async function repairTransaction<T>(
  db: PrismaClient,
  read: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  const options = {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    timeout: PROGRAM_TRANSACTION_MS,
  };
  try {
    return await db.$transaction(read, options);
  } catch (error) {
    if (!isPrismaSerializationConflict(error)) throw error;
    return db.$transaction(read, options);
  }
}

async function lockRepairSource(tx: Prisma.TransactionClient, { actorId, sourceId }: SourceKey) {
  await lockRecipeReviewAdministrator(await within(tx), actorId);
  // Keep the activation/source lock order used by ordinary claims and selection.
  const [selected] = await tx.$queryRaw<{ revision: number | null; generation: number }[]>`
    SELECT revision, generation FROM "ImporterRecipeActivation"
    WHERE "sourceId" = ${sourceId} FOR UPDATE
  `;
  if (!selected || selected.revision === null) return null;
  const [locked] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "FestivalSource" WHERE id = ${sourceId} FOR UPDATE
  `;
  return locked ? { revision: selected.revision, generation: selected.generation } : null;
}

export async function readRepairCapture(
  tx: Prisma.TransactionClient,
  actorId: string,
  captureId: string,
  now: string,
) {
  const capture = await readProgramCaptureEvidence(
    await within(tx),
    { id: captureId, actorId },
    now,
  );
  if (
    capture.status !== "verified" ||
    !capture.catalogueContext ||
    (capture.catalogueContext.version !== 3 &&
      capture.catalogueContext.version !== 4 &&
      capture.catalogueContext.version !== 5)
  )
    return null;
  const row = await tx.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: captureId },
    select: { manifest: true },
  });
  const manifest = readSealedRecipeManifest(row.manifest, capture.manifestSha256);
  const document = manifest?.documents[0];
  if (
    !document ||
    manifest.documents.length !== capture.captures.length ||
    document.format !== "html"
  )
    return null;
  if (document.observedAt < capture.attempt.claimedAt) return null;
  return {
    ...capture,
    baseline: capture.catalogueContext,
    document,
    documents: manifest.documents,
  };
}

function isPinned(
  capture: Capture,
  metadata: {
    sourceId: string;
    editionId: string;
    revision: number;
    generation: number;
    programSha256: string;
  },
): capture is VerifiedCapture {
  if (!capture) return false;
  const { sourceId, editionId, revision, generation } = capture.attempt;
  return (
    sourceId === metadata.sourceId &&
    editionId === metadata.editionId &&
    revision === metadata.revision &&
    generation === metadata.generation &&
    capture.programSha256 === metadata.programSha256
  );
}

function captureRef(captureId: string, captured: VerifiedCapture) {
  return {
    captureId,
    attemptPinId: captured.attempt.id,
    manifestSha256: captured.manifestSha256,
    expiresAt: captured.expiresAt.toISOString(),
  };
}

export function verifyRepairResult(
  draft: StoredProgramDraft,
  capture: Pick<VerifiedCapture, "captures" | "baseline" | "chainProof">,
  result: RecipeProgramResult,
  authority: ProgramAuthority,
  verification?: RecipeProgramResult,
) {
  if (result.status !== "parsed") return repairBlocked(result.reason);
  const input = programCaptureInput(draft.binding, capture.captures, capture.chainProof);
  const proof = verifyProgramDocuments(
    result.value,
    input.documents,
    authority,
    capture.baseline,
    draft.binding,
    verification,
  );
  if (proof.status === "blocked" || "observation" in proof) return proof;
  if ("profile" in authority && authority.evidenceAuthority.storedVerification?.diagnosticOnly)
    return {
      status: "verified" as const,
      observation: { candidate: proof.candidate, diagnosticYear: authority.editionYear },
    };
  if (proof.status === "diagnostic") return repairBlocked("programCandidateEvidenceUnproven");
  if (
    "profile" in authority &&
    !optionalProgramHtml(draft.binding) &&
    (hasStoredVerificationChild(authority.evidenceAuthority.storedVerification) ||
      draft.binding.pageSequence?.routes.some((route) => "inventory" in route)) &&
    isOrdinaryAdmissionWarning(proof.candidate)
  )
    return repairBlocked("programCandidateEvidenceUnproven");
  return {
    status: "verified" as const,
    observation: {
      candidate: proof.candidate,
      ...("sourceCredits" in proof &&
        proof.sourceCredits && {
          undatedEdition: {
            id: capture.baseline.editionId,
            year: authority.editionYear,
            startDate: capture.baseline.startDate,
            endDate: capture.baseline.endDate,
          },
        }),
      ...("editionInterval" in proof && { editionInterval: proof.editionInterval }),
      ...(proof.catalogueTitleInterval && { catalogueTitleInterval: proof.catalogueTitleInterval }),
      ...("announcementInterval" in proof && { announcementInterval: proof.announcementInterval }),
    },
  };
}

async function readHealthyCapture(
  tx: Prisma.TransactionClient,
  key: Pick<CaseMetadata, "sourceId" | "generation" | "revision" | "programSha256">,
  authority: ProgramAuthority,
  lastSuccessAt: Date,
  draft: StoredProgramDraft,
) {
  const { sourceId, generation, revision } = key;
  const wholeCandidate = "profile" in authority;
  const dates = !wholeCandidate && authority.allowedFields[0] === "startDate";
  const entryFetchUrl = recipeEntryFetchUrl(draft.binding);
  const findLatest = (id?: string) =>
    tx.ingestionAttempt.findFirst({
      ...(id && { cursor: { id }, skip: 1 }),
      where: {
        status: {
          in: wholeCandidate
            ? ["UNCHANGED", "PUBLISHABLE", "REVIEW"]
            : dates
              ? ["UNCHANGED", "REVIEW"]
              : ["REVIEW"],
        },
        error: null,
        endedAt: { lte: lastSuccessAt },
        requestedUrl: authority.sourceUrl,
        festivalSlug: authority.festivalSlug,
        recipeCapture: {
          sourceId,
          revision,
          recordedBy: RECIPE_WORKER_LABEL,
          pin: { generation },
        },
      },
      orderBy: [{ endedAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        status: true,
        endedAt: true,
        httpStatus: true,
        finalUrl: true,
        candidate: {
          select: {
            id: true,
            sourceYear: true,
            reviewState: true,
            publishable: true,
            publishedAt: true,
            warnings: true,
            normalized: true,
            _count: { select: { diffs: true, evidence: true } },
          },
        },
        recipeCapture: {
          select: {
            id: true,
            pinId: true,
            manifestSha256: true,
            manifest: true,
            expiresAt: true,
            recordedAt: true,
            pin: { select: { claimedAt: true } },
          },
        },
      },
    });
  let latest = await findLatest();
  while (wholeCandidate && latest) {
    const { candidate, recipeCapture } = latest;
    if (
      latest.httpStatus !== 200 ||
      latest.finalUrl !== entryFetchUrl ||
      !candidate ||
      candidate.sourceYear !== authority.editionYear ||
      !recipeCapture?.pinId
    )
      return null;
    const { id: captureId, pinId: attemptPinId, manifestSha256 } = recipeCapture;
    const manifest = readSealedRecipeManifest(recipeCapture.manifest, manifestSha256);
    if (
      !manifest ||
      manifest.pairSha256 !== programPairSha256(draft) ||
      manifest.programSha256 !== key.programSha256 ||
      manifest.expiresAt !== recipeCapture.expiresAt.toISOString() ||
      manifest.programResult?.outcome.status !== "candidate"
    )
      return null;
    let reviewWarnings;
    const admissionHold =
      "profile" in authority &&
      !optionalProgramHtml(draft.binding) &&
      hasStoredVerificationChild(authority.evidenceAuthority.storedVerification) &&
      isOrdinaryAdmissionWarning(candidate.normalized);
    const completeReview =
      latest.status === "REVIEW" &&
      "profile" in authority &&
      authority.evidenceAuthority.storedVerification?.completeCandidate &&
      candidate._count.evidence > 0;
    if (latest.status === "REVIEW") {
      const approval = await readProgramCandidateApproval(await within(tx), candidate.id);
      if (approval.status === "approved") {
        return !manifest.programResult.outcome.diagnostic &&
          approval.attemptPinId === attemptPinId &&
          approval.completedAt >= latest.endedAt.toISOString() &&
          approval.completedAt <= lastSuccessAt.toISOString() &&
          approval.intent.captureId === captureId &&
          approval.intent.manifestSha256 === manifestSha256
          ? {
              captureId,
              dateApproval: null,
              approvedCandidateDateAuditId:
                approval.roster || approval.editionFacts ? undefined : approval.auditId,
              completedAt: approval.completedAt,
            }
          : null;
      }
      // A checked warning with no proposed changes may serve as a repair control when facts were verified.
      if (
        approval.status !== "missing" ||
        candidate.reviewState !== "PENDING" ||
        candidate.publishable ||
        candidate.publishedAt ||
        !Array.isArray(candidate.warnings) ||
        !(await matchesRecipeStagingAudit(
          await within(tx),
          candidate.id,
          { captureId, attemptPinId, manifestSha256 },
          RECIPE_WORKER_LABEL,
        ))
      )
        return null;
      reviewWarnings = candidate.warnings;
    }
    const acknowledgement = await readProgramCandidateAcknowledgement(await within(tx), {
      attemptId: latest.id,
      candidateId: candidate.id,
      captureId,
      attemptPinId,
      manifestSha256,
      expectedYear: authority.editionYear,
    });
    const claimedAt = recipeCapture.pin?.claimedAt.toISOString();
    if (
      !acknowledgement ||
      acknowledgement.completedAt < latest.endedAt ||
      acknowledgement.completedAt > lastSuccessAt ||
      recipeCapture.recordedAt > acknowledgement.completedAt ||
      !claimedAt ||
      (!reviewWarnings && acknowledgement.completedAt.getTime() !== latest.endedAt.getTime()) ||
      (reviewWarnings !== undefined && acknowledgement.publicationId !== null) ||
      manifest.documents.some(
        ({ observedAt }) =>
          observedAt > acknowledgement.completedAt.toISOString() || observedAt < claimedAt,
      )
    )
      return null;
    const publication = await tx.catalogPublication.findUnique({
      where: { sourceId: "ingestion:" + candidate.id },
      select: { id: true },
    });
    if ((publication?.id ?? null) !== acknowledgement.publicationId) return null;
    const completeHold = completeReview && acknowledgement.diagnostic?.kind === "completeCandidate";
    if (
      reviewWarnings &&
      !completeHold &&
      (!reviewWarnings.length || (!admissionHold && candidate._count.diffs !== 0))
    )
      return null;
    if (manifest.programResult.outcome.diagnostic || admissionHold || completeHold) {
      if (
        !reviewWarnings ||
        (!completeHold &&
          (admissionHold
            ? acknowledgement.diagnostic?.kind !== "ordinaryAdmissionUnproven"
            : candidate._count.evidence !== 0 || acknowledgement.diagnostic?.kind !== undefined))
      )
        return null;
      if (acknowledgement.diagnostic) {
        if (
          !diagnosticObservationMatches(acknowledgement, candidate.normalized, candidate.warnings)
        )
          return null;
        if (
          "profile" in authority &&
          authority.evidenceAuthority.storedVerification?.diagnosticOnly
        )
          return {
            captureId,
            dateApproval: null,
            reviewWarnings,
            completedAt: acknowledgement.completedAt.toISOString(),
          };
      } else {
        // Older receipts still bind the sealed no-fact outcome and exact staged candidate.
        const proof = readProgramCandidate(candidate.normalized, manifest.documents[0], authority);
        if (
          proof.status !== "diagnostic" ||
          !isDeepStrictEqual(proof.candidate.warnings, reviewWarnings)
        )
          return null;
      }
      latest = await findLatest(latest.id);
      continue;
    }
    if (acknowledgement.diagnostic) return null;
    return {
      captureId,
      dateApproval: null,
      reviewWarnings,
      completedAt: acknowledgement.completedAt.toISOString(),
    };
  }
  if (!latest) return undefined;
  const { candidate, recipeCapture } = latest;
  if (!recipeCapture?.pinId) return null;
  const { id: captureId, pinId: attemptPinId, manifestSha256 } = recipeCapture;
  if (dates) {
    if (latest.httpStatus !== 200 || latest.finalUrl !== authority.sourceUrl) return null;
    if (latest.status === "REVIEW") {
      if (!candidate || candidate.sourceYear !== authority.editionYear) return null;
      const approval = await readDateReviewApproval(await within(tx), candidate.id);
      return approval.status === "approved" &&
        approval.attemptPinId === attemptPinId &&
        approval.programSha256 === key.programSha256 &&
        approval.completedAt === lastSuccessAt.toISOString() &&
        approval.intent.captureId === captureId &&
        approval.intent.manifestSha256 === manifestSha256
        ? { captureId, dateApproval: approval }
        : null;
    }
    if (candidate) return null;
    const [audit, duplicate] = await tx.adminAuditEntry.findMany({
      where: {
        actorId: null,
        actorLabel: RECIPE_WORKER_LABEL,
        action: "ingestion.recipe.acknowledge-dates",
        target: latest.id,
        createdAt: lastSuccessAt,
      },
      select: { metadata: true },
      take: 2,
    });
    const parsed = z
      .object({
        captureId: z.uuidv4(),
        attemptPinId: z.uuidv4(),
        manifestSha256: sha256,
        expectedYear: z.int(),
      })
      .safeParse(audit?.metadata);
    return !duplicate &&
      parsed.success &&
      parsed.data.captureId === captureId &&
      parsed.data.attemptPinId === attemptPinId &&
      parsed.data.manifestSha256 === manifestSha256 &&
      parsed.data.expectedYear === authority.editionYear
      ? { captureId, dateApproval: null }
      : null;
  }
  if (!candidate || candidate.sourceYear !== authority.editionYear) return null;
  const event = await readRecipeImportEvent(await within(tx), attemptPinId);
  if (
    event?.notice !== "review" ||
    event.profile !== "lineup" ||
    event.sourceId !== sourceId ||
    event.candidateId !== candidate.id ||
    event.completedAt !== lastSuccessAt.toISOString() ||
    !(await matchesRecipeStagingAudit(await within(tx), candidate.id, {
      captureId,
      attemptPinId,
      manifestSha256,
    }))
  )
    return null;
  return { captureId, dateApproval: null };
}

/** Read the current native parser failure with its sealed input and approved recipe. */
export async function readCurrentRepairFailure(tx: Prisma.TransactionClient, key: CaseKey) {
  const { actorId, sourceId, failureAuditId } = key;
  const selection = await lockRepairSource(tx, key);
  if (!selection) return repairBlocked("selectionChanged");
  const source = await tx.festivalSource.findUniqueOrThrow({
    where: { id: sourceId },
    select: {
      updatedAt: true,
      leaseOwner: true,
      leaseExpiresAt: true,
      leaseRecipeAttemptId: true,
      leaseRecipeRevision: true,
      leaseRecipeGeneration: true,
      reviewPinId: true,
      lastAttemptAt: true,
      lastSuccessAt: true,
      lastError: true,
      consecutiveFailures: true,
      nextRunAt: true,
      deprecatedAt: true,
      failureStartedAt: true,
      cadenceSeconds: true,
    },
  });
  const now = new Date();
  if (source.leaseExpiresAt && source.leaseExpiresAt > now) return repairBlocked("sourceLeased");
  const { lastAttemptAt, nextRunAt } = source;
  if (
    !lastAttemptAt ||
    !nextRunAt ||
    source.lastError !== "parser_error" ||
    !source.consecutiveFailures ||
    source.reviewPinId
  )
    return repairBlocked("failureNotCurrent");
  const audit = await readProgramFailureAudit(await within(tx), { sourceId, failureAuditId });
  if (!audit || audit.createdAt.getTime() !== lastAttemptAt.getTime())
    return repairBlocked("invalidFailureAudit");
  const { revision, generation, attemptPinId, captureId, reason } = audit;
  if (revision !== selection.revision || generation !== selection.generation)
    return repairBlocked("selectionChanged");
  const [latest, other] = await tx.recipeAttemptPin.findMany({
    where: { sourceId },
    orderBy: [{ claimedAt: "desc" }, { id: "desc" }],
    take: 2,
    select: { id: true, claimedAt: true },
  });
  if (
    latest?.id !== attemptPinId ||
    latest.claimedAt > lastAttemptAt ||
    latest.claimedAt.getTime() === other?.claimedAt.getTime()
  )
    return repairBlocked("failureNotCurrent");

  const draft = await loadApplicableStoredRecipeDraft(await within(tx), { sourceId, revision });
  const proof = await readProgramSelectionProof(await within(tx), sourceId, draft, generation);
  const registered = await readProgramSelectionSource(await within(tx), sourceId, draft);
  if (
    !proof ||
    !registered ||
    proof.authority.festivalSlug !== registered.identity.festivalSlug ||
    (!draft.binding.pageSequence && !nativeProgramDocumentCount(draft.binding))
  )
    return repairBlocked("selectionChanged");
  const { authority } = proof;
  const version = programCatalogueVersion(authority);
  const scopeApproval =
    "authorityAuditId" in proof
      ? await readRecipeSourceAuthority(await within(tx), registered.scopeKey)
      : null;
  if (
    version !== 3 &&
    (!scopeApproval ||
      !("authorityAuditId" in proof) ||
      !(await matchesProgramSourceAuthority(
        await within(tx),
        registered,
        proof.authorityAuditId,
        authority,
      )))
  )
    return repairBlocked("selectionChanged");
  const pin = {
    sourceId,
    editionId: draft.editionId,
    revision,
    generation,
    programSha256: draft.programSha256,
  };
  const failed = await readRepairCapture(tx, actorId, captureId, now.toISOString());
  if (
    !isPinned(failed, pin) ||
    failed.attempt.id !== attemptPinId ||
    failed.baseline.version !== version ||
    failed.document.observedAt > lastAttemptAt.toISOString()
  )
    return repairBlocked("failedCaptureUnavailable");
  const fault = verifyRepairResult(
    draft,
    failed,
    failed.programResult,
    authority,
    failed.verificationResult,
  );
  if (fault.status !== "blocked" || fault.reason !== reason)
    return repairBlocked("failedCaptureMismatch");
  const baseline = await readRecipeCatalogueContext(await within(tx), draft.editionId, version);
  return {
    status: "failure" as const,
    pin,
    reason,
    captureId,
    source,
    claimedAt: latest.claimedAt,
    now,
    draft,
    proof,
    authority,
    version,
    scopeApproval,
    baseline,
    failed,
    nextRunAt,
  };
}

async function readCurrentRepairCase(tx: Prisma.TransactionClient, key: CaseKey) {
  const { actorId, sourceId, failureAuditId } = key;
  const failure = await readCurrentRepairFailure(tx, key);
  if (failure.status === "blocked") return failure;
  const { pin, reason, captureId, source, claimedAt, now, draft, proof, authority } = failure;
  const { version, scopeApproval, baseline, failed, nextRunAt } = failure;
  const { lastSuccessAt } = source;
  if (lastSuccessAt && lastSuccessAt >= claimedAt)
    return repairBlocked("healthyCaptureUnavailable");
  const nativeControl = lastSuccessAt
    ? await readHealthyCapture(tx, pin, authority, lastSuccessAt, draft)
    : undefined;
  const workerControl = nativeControl
    ? await readRepairCapture(tx, actorId, nativeControl.captureId, now.toISOString())
    : null;
  const selectedControl =
    nativeControl === undefined && proof.controlCapture
      ? await readApprovedProgramControl(
          await within(tx),
          { sourceId, draft, ...proof.controlCapture },
          now.toISOString(),
        )
      : null;
  let healthyWorker;
  if (
    nativeControl &&
    lastSuccessAt &&
    isPinned(workerControl, pin) &&
    workerControl.baseline.version === version &&
    workerControl.document.observedAt <= (nativeControl.completedAt ?? lastSuccessAt.toISOString())
  ) {
    const observed = verifyRepairResult(
      draft,
      workerControl,
      workerControl.programResult,
      authority,
      workerControl.verificationResult,
    );
    const { captureId: healthyId, dateApproval } = nativeControl;
    const dateApprovalAuditId = dateApproval?.auditId ?? nativeControl.approvedCandidateDateAuditId;
    if (
      observed.status === "verified" &&
      (!dateApproval || isDeepStrictEqual(observed.observation, dateApproval.observation)) &&
      (!nativeControl.reviewWarnings ||
        ("candidate" in observed.observation &&
          isDeepStrictEqual(observed.observation.candidate.warnings, nativeControl.reviewWarnings)))
    ) {
      healthyWorker = {
        ref: {
          ...captureRef(healthyId, workerControl),
          ...(dateApprovalAuditId && { dateApprovalAuditId }),
          ...(nativeControl.completedAt &&
            nativeControl.completedAt !== lastSuccessAt.toISOString() && {
              acknowledgedAt: nativeControl.completedAt,
            }),
        },
        capture: workerControl,
      };
    }
  }
  const healthySelection =
    selectedControl &&
    proof.controlCapture &&
    selectedControl.document.sha256 === proof.documentSha256 &&
    selectedControl.document.observedAt === proof.observedAt &&
    selectedControl.document.observedAt <= claimedAt.toISOString()
      ? {
          ref: {
            captureId: proof.controlCapture.id,
            attemptPinId: null,
            manifestSha256: proof.controlCapture.manifestSha256,
            expiresAt: proof.controlCapture.expiresAt,
          },
          capture: { ...selectedControl, baseline, outputSha256: proof.outputSha256 },
        }
      : null;
  const healthy = healthyWorker ?? healthySelection;
  if (!healthy) return repairBlocked("healthyCaptureUnavailable");
  const metadata: CaseMetadata = {
    version: 1,
    ...pin,
    pairSha256: programPairSha256(draft),
    failureAuditId,
    reason,
    failed: captureRef(captureId, failed),
    healthy: healthy.ref,
    sourceSha256: jsonDigest(JSON.parse(JSON.stringify(source))),
  };
  return {
    status: "current" as const,
    metadata,
    draft,
    authority,
    scopeApproval,
    baseline,
    failed,
    healthy: healthy.capture,
    nextRunAt,
  };
}

async function currentRepairCase(tx: Prisma.TransactionClient, key: CaseKey) {
  try {
    return await readCurrentRepairCase(tx, key);
  } catch (error) {
    if (error instanceof RecipeNotApplicableError || error instanceof RecipeCatalogueContextError)
      return repairBlocked("selectionChanged");
    throw error;
  }
}

/** Record scope and immutable evidence references. Opening a case does not claim or retry the source. */
export function openProgramRepairCase(db: PrismaClient, key: CaseKey) {
  return repairTransaction(db, async (tx) => {
    const current = await currentRepairCase(tx, key);
    if (current.status === "blocked") return current;
    const { sourceId, actorId, failureAuditId } = key;
    const where = { action: caseAction, resourceKey: sourceId, target: failureAuditId };
    const [existing, duplicate] = await tx.adminAuditEntry.findMany({
      where,
      take: 2,
      select: { id: true, actorId: true, actorLabel: true, metadata: true },
    });
    if (
      duplicate ||
      (existing &&
        (!existing.actorId ||
          existing.actorLabel !== repairActorLabel ||
          !isDeepStrictEqual(existing.metadata, current.metadata)))
    )
      return repairBlocked("caseChanged");
    const audit =
      existing ??
      (await tx.adminAuditEntry.create({
        data: { ...where, actorId, actorLabel: repairActorLabel, metadata: current.metadata },
        select: { id: true },
      }));
    return {
      status: "opened" as const,
      caseId: audit.id,
      ...current.metadata,
      retryAt: current.nextRunAt.toISOString(),
    };
  });
}

export async function readBoundProgramRepairCase(
  tx: Prisma.TransactionClient,
  { actorId, sourceId, caseId }: SourceKey & { caseId: string },
) {
  await lockRecipeReviewAdministrator(await within(tx), actorId);
  const row = await tx.adminAuditEntry.findUnique({
    where: {
      id: caseId,
      resourceKey: sourceId,
      action: caseAction,
      actorId: { not: null },
      actorLabel: repairActorLabel,
    },
    select: { target: true, metadata: true },
  });
  const stored = caseMetadata.safeParse(row?.metadata);
  if (
    !stored.success ||
    row?.target !== stored.data.failureAuditId ||
    stored.data.sourceId !== sourceId
  )
    return repairBlocked("invalidCase");
  const current = await currentRepairCase(tx, { actorId, sourceId, failureAuditId: row.target });
  if (current.status === "blocked") return current;
  if (!isDeepStrictEqual(current.metadata, stored.data)) return repairBlocked("caseChanged");
  return current;
}

/** An event can repair only a withheld single-page proof. Sequence pairs still need administrator review. */
export function pageRepairVerification(
  current: Extract<Awaited<ReturnType<typeof readBoundProgramRepairCase>>, { status: "current" }>,
  mode: "event" | "administrator",
) {
  const { authority, draft, scopeApproval, failed } = current;
  if (!scopeApproval || !("profile" in authority) || !draft.recipe.verification) return;
  const before = authority.evidenceAuthority.storedVerification;
  const complete = before?.completeCandidate;
  const datedEntry =
    nativeProgramDocumentCount(draft.binding) === 1 &&
    scopeApproval.review.transport === "directEntry" &&
    before?.documentRoles &&
    Object.values(before.documentRoles).every((role) => role === "entry") &&
    complete?.requiredFields.includes("startDate") &&
    complete.requiredFields.includes("endDate");
  if (mode === "event") {
    const proof = failed.verificationResult;
    return datedEntry &&
      isDeepStrictEqual(proof, { status: "parsed", value: { status: "withheld" } })
      ? before
      : undefined;
  }
  const fullSequence =
    before?.reviewOnly &&
    complete?.pageSequence &&
    (["startDate", "endDate", "headliners", "lineup", "ticketStatus", "ticketsUrl"] as const).every(
      (field) => complete.requiredFields.includes(field),
    );
  return datedEntry || fullSequence ? before : undefined;
}

/** Protected operator input. Raw evidence and executable source are read only after both pins are revalidated. */
export function readProgramRepairCase(db: PrismaClient, key: SourceKey & { caseId: string }) {
  return repairTransaction(db, async (tx) => {
    const current = await readBoundProgramRepairCase(tx, key);
    if (current.status === "blocked") return current;
    const { metadata, draft, authority, baseline, failed, healthy } = current;
    const required =
      requiredProgramHtmlChild(draft.binding) ?? followProgramHtmlChild(draft.binding);
    const chain = draft.binding.linkedHtmlChain;
    const supplement = draft.binding.ticketSupplement;
    const optional = optionalProgramHtml(draft.binding);
    const sequence = draft.binding.pageSequence;
    const original = (
      ref: z.infer<typeof controlRef>,
      capture: Pick<VerifiedCapture, "document" | "captures" | "chainProof">,
    ) => {
      const [entry, child, terminal] = capture.captures;
      const artifact = ({ url, observedAt, body }: (typeof capture.captures)[number]) => ({
        url,
        observedAt,
        sha256: sha256Text(body),
        text: body,
      });
      const linked = child && artifact(child);
      const inputs =
        (optional || sequence) &&
        programCaptureInput(draft.binding, capture.captures, capture.chainProof).documents;
      const pages =
        sequence &&
        inputs?.map((part) => ({
          ...artifact(part),
          role: part.stepId,
          format: part.format,
        }));
      const extraDocuments =
        pages?.slice(1) ??
        optional?.map(({ role }) => {
          const doc = inputs?.find(({ stepId }) => stepId === role);
          return doc
            ? { role, format: doc.format, ...artifact(doc) }
            : { role, absent: true as const };
        });
      return {
        ...ref,
        url: capture.document.url,
        format: capture.document.format,
        observedAt: capture.document.observedAt,
        documentSha256: capture.document.sha256,
        body: entry.body,
        linkedText: required || chain || supplement || optional || sequence ? undefined : linked,
        ...(pages && {
          sequenceSha256: sha256Text(
            JSON.stringify(
              pages.map(({ role, url, format, observedAt, sha256 }) => [
                role,
                url,
                format,
                observedAt,
                sha256,
              ]),
            ),
          ),
        }),
        extraDocuments: supplement
          ? capture.captures.slice(1).map((part, index) => ({
              ...artifact(part),
              format: part.format,
              role: index === 0 && supplement.primary ? supplement.primary.role : supplement.role,
            }))
          : extraDocuments,
        requiredHtml: required && linked ? { ...linked, role: required.role } : undefined,
        chainedHtml:
          chain && linked && terminal
            ? [
                { ...linked, role: chain.first.role },
                { ...artifact(terminal), role: chain.second.role },
              ]
            : undefined,
      };
    };
    return {
      status: "ready" as const,
      caseId: key.caseId,
      sourceId: metadata.sourceId,
      failureAuditId: metadata.failureAuditId,
      generation: metadata.generation,
      reason: metadata.reason,
      retryAt: current.nextRunAt.toISOString(),
      edition: {
        id: baseline.editionId,
        year: baseline.year,
        startDate: baseline.startDate,
        endDate: baseline.endDate,
      },
      sourceUrlSha256: sha256Text(authority.sourceUrl),
      ...(isArchiveProgramScope(authority) &&
        draft.binding.entryMaxBytes && { entryMaxBytes: draft.binding.entryMaxBytes }),
      ...(required?.kind === "requiredDocument" &&
        required.maxBytes && {
          requiredMaxBytes: required.maxBytes,
        }),
      verification: pageRepairVerification(current, "event")
        ? draft.recipe.verification
        : undefined,
      followLinkPattern: followProgramHtmlChild(draft.binding)?.followLinkPattern,
      ticketSupplement: supplement,
      pageSequence: sequence && {
        maxPages: sequence.maxPages,
        // Repair can see the public evidence URL and projection. Only the reviewed binding owns provider settings.
        routes: sequence.routes.map((route) =>
          "inventory" in route ? { url: route.url, format: route.format } : route,
        ),
      },
      optionalHtml: optional ? (true as const) : undefined,
      authority,
      program: {
        revision: draft.revision,
        codeRevision: draft.recipe.revision,
        engine: draft.recipe.engine,
        sha256: metadata.programSha256,
        source: draft.recipe.source,
      },
      failed: original(metadata.failed, failed),
      healthy: original(metadata.healthy, healthy),
    };
  });
}
