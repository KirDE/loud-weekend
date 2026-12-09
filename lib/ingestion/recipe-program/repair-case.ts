import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { migrationDigest } from "../recipe-migration-parity.ts";
import {
  MAX_RECIPE_CAPTURE_RETENTION_MS,
  captureTimestamp,
  sha256Text,
} from "../recipes/capture.ts";
import { readProgramCaptureEvidence, RECIPE_WORKER_LABEL } from "../recipes/capture-store.ts";
import {
  RecipeCatalogueContextError,
  readRecipeCatalogueContext,
} from "../recipes/catalogue-context.ts";
import { RecipeNotApplicableError, loadApplicableStoredRecipeDraft } from "../recipes/drafts.ts";
import { readRecipeImportEvent } from "../recipes/import-event.ts";
import { programCaptureInput } from "../recipes/program-captures.ts";
import {
  programPairSha256,
  readProgramSelectionProof,
  readProgramSelectionSource,
  type StoredProgramDraft,
} from "../recipes/program-selection.ts";
import { lockRecipeReviewAdministrator } from "../recipes/review-preflight.ts";
import { matchesRecipeStagingAudit } from "../recipes/review-receipt.ts";
import { readSealedRecipeManifest } from "../recipes/sealed-replay.ts";
import { verifyProgramLineupEvidence, type ProgramLineupAuthority } from "./evidence.ts";
import type { RecipeProgramResult } from "./protocol.ts";

const caseAction = "ingestion.recipe.program-repair.opened";
const failureAction = "ingestion.recipe.program-failed";
export const repairActorLabel = "importer-recipe-operator";
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const failure = z.strictObject({
  attemptPinId: z.uuidv4(),
  generation: z.int().positive(),
  revision: z.int().positive(),
  captureId: z.uuidv4(),
  reason: z.string().min(1).max(80),
});
const evidenceRef = z.strictObject({
  attemptPinId: z.uuidv4(),
  captureId: z.uuidv4(),
  manifestSha256: sha256,
  expiresAt: captureTimestamp,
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
  reason: failure.shape.reason,
  failed: evidenceRef,
  healthy: evidenceRef,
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
  const options = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };
  try {
    return await db.$transaction(read, options);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2034")
      throw error;
    return db.$transaction(read, options);
  }
}

async function lockRepairSource(tx: Prisma.TransactionClient, { actorId, sourceId }: SourceKey) {
  await lockRecipeReviewAdministrator(tx, actorId);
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

async function readRepairCapture(
  tx: Prisma.TransactionClient,
  actorId: string,
  captureId: string,
  now: string,
) {
  const capture = await readProgramCaptureEvidence(tx, { id: captureId, actorId }, now);
  if (capture.status !== "verified" || capture.catalogueContext?.version !== 3) return null;
  const row = await tx.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: captureId },
    select: { manifest: true },
  });
  const manifest = readSealedRecipeManifest(row.manifest, capture.manifestSha256);
  const document = manifest?.version === 3 && manifest.documents[0];
  if (!document || capture.captures.length !== 1 || document.format !== "html") return null;
  if (document.observedAt < capture.attempt.claimedAt) return null;
  return { ...capture, baseline: capture.catalogueContext, document };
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
  capture: VerifiedCapture,
  result: RecipeProgramResult,
  authority: ProgramLineupAuthority,
) {
  if (result.status !== "parsed") return repairBlocked(result.reason);
  const input = programCaptureInput(draft.binding, capture.captures);
  return verifyProgramLineupEvidence(result.value, input.documents[0], authority);
}

async function readHealthyCaptureId(
  tx: Prisma.TransactionClient,
  key: Pick<CaseMetadata, "sourceId" | "generation" | "revision">,
  authority: ProgramLineupAuthority,
  lastSuccessAt: Date,
) {
  const { sourceId, generation, revision } = key;
  const latest = await tx.ingestionAttempt.findFirst({
    where: {
      status: "REVIEW",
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
      candidate: { select: { id: true, sourceYear: true } },
      recipeCapture: { select: { id: true, pinId: true, manifestSha256: true } },
    },
  });
  const { candidate, recipeCapture } = latest ?? {};
  if (!candidate || candidate.sourceYear !== authority.editionYear || !recipeCapture?.pinId)
    return null;
  const { id: captureId, pinId: attemptPinId, manifestSha256 } = recipeCapture;
  const event = await readRecipeImportEvent(tx, attemptPinId);
  if (
    event?.notice !== "review" ||
    event.profile !== "lineup" ||
    event.sourceId !== sourceId ||
    event.candidateId !== candidate.id ||
    event.completedAt !== lastSuccessAt.toISOString() ||
    !(await matchesRecipeStagingAudit(tx, candidate.id, {
      captureId,
      attemptPinId,
      manifestSha256,
    }))
  )
    return null;
  return captureId;
}

async function readCurrentRepairCase(tx: Prisma.TransactionClient, key: CaseKey) {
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
  const { lastAttemptAt, lastSuccessAt, nextRunAt } = source;
  if (
    !lastAttemptAt ||
    !nextRunAt ||
    source.lastError !== "parser_error" ||
    !source.consecutiveFailures ||
    source.reviewPinId
  )
    return repairBlocked("failureNotCurrent");
  const audit = await tx.adminAuditEntry.findUnique({
    where: {
      id: failureAuditId,
      resourceKey: sourceId,
      action: failureAction,
      actorId: null,
      actorLabel: RECIPE_WORKER_LABEL,
    },
    select: { metadata: true, createdAt: true },
  });
  const decoded = failure.safeParse(audit?.metadata);
  if (!audit || !decoded.success || audit.createdAt < lastAttemptAt)
    return repairBlocked("invalidFailureAudit");
  const { revision, generation, attemptPinId, captureId, reason } = decoded.data;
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

  const draft = await loadApplicableStoredRecipeDraft(tx, { sourceId, revision });
  if (draft.kind !== "program") return repairBlocked("selectionChanged");
  const proof = await readProgramSelectionProof(tx, sourceId, draft, generation);
  const registered = await readProgramSelectionSource(tx, sourceId, draft);
  if (
    !proof ||
    !registered ||
    proof.authority.festivalSlug !== registered.festivalSlug ||
    draft.binding.documentPaths.length !== 1 ||
    draft.binding.documentPaths[0] !== draft.binding.entryPath
  )
    return repairBlocked("selectionChanged");
  const { authority } = proof;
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
    failed.document.observedAt > lastAttemptAt.toISOString()
  )
    return repairBlocked("failedCaptureUnavailable");
  const fault = verifyRepairResult(draft, failed, failed.programResult, authority);
  if (fault.status !== "blocked" || fault.reason !== reason)
    return repairBlocked("failedCaptureMismatch");
  if (
    !lastSuccessAt ||
    lastSuccessAt >= latest.claimedAt ||
    now.getTime() - lastSuccessAt.getTime() >= MAX_RECIPE_CAPTURE_RETENTION_MS
  )
    return repairBlocked("healthyCaptureUnavailable");
  const healthyId = await readHealthyCaptureId(tx, pin, authority, lastSuccessAt);
  const healthy = healthyId && (await readRepairCapture(tx, actorId, healthyId, now.toISOString()));
  if (
    !healthyId ||
    !healthy ||
    !isPinned(healthy, pin) ||
    healthy.document.observedAt > lastSuccessAt.toISOString() ||
    verifyRepairResult(draft, healthy, healthy.programResult, authority).status !== "verified"
  )
    return repairBlocked("healthyCaptureUnavailable");
  const baseline = await readRecipeCatalogueContext(tx, draft.editionId, 3);
  const metadata: CaseMetadata = {
    version: 1,
    ...pin,
    pairSha256: programPairSha256(draft),
    failureAuditId,
    reason,
    failed: captureRef(captureId, failed),
    healthy: captureRef(healthyId, healthy),
    sourceSha256: migrationDigest(JSON.parse(JSON.stringify(source))),
  };
  return {
    status: "current" as const,
    metadata,
    draft,
    authority,
    baseline,
    failed,
    healthy,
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
  await lockRecipeReviewAdministrator(tx, actorId);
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

/** Protected operator input. Raw evidence and executable source are read only after both pins are revalidated. */
export function readProgramRepairCase(db: PrismaClient, key: SourceKey & { caseId: string }) {
  return repairTransaction(db, async (tx) => {
    const current = await readBoundProgramRepairCase(tx, key);
    if (current.status === "blocked") return current;
    const { metadata, draft, authority, baseline, failed, healthy } = current;
    const original = (ref: z.infer<typeof evidenceRef>, capture: VerifiedCapture) => ({
      ...ref,
      url: capture.document.url,
      format: capture.document.format,
      observedAt: capture.document.observedAt,
      documentSha256: capture.document.sha256,
      body: capture.captures[0].body,
    });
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
