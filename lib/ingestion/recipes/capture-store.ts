import {
  PROGRAM_TRANSACTION_MS,
  CAPTURE_QUOTA_BYTES,
  SOURCE_CAPTURE_BYTES,
  SOURCE_CONTROL_RESERVE_BYTES,
} from "../program-budgets.ts";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  SEQUENCE_BODY_BYTES,
  serializeCapturedProgramResult,
  type RecipeProgramResult,
} from "../recipe-program/protocol.ts";
import { importedEditionSql } from "../../catalog/new-edition.ts";
import { decodeRecipeCatalogueContext } from "./catalogue-context.ts";
import {
  captureAcquisition,
  captureTimestamp,
  sha256Text,
  MAX_RECIPE_CAPTURE_RETENTION_MS,
  MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS,
  type Capture,
  type CaptureAcquisition,
} from "./capture.ts";
import { loadApplicableStoredRecipeDraft, requireRecipeAdministrator } from "./drafts.ts";
import { validNativeProgramCount, type ProgramHtmlChainProof } from "./program-captures.ts";
import type { StoredProgramDraft } from "./program-selection.ts";
import {
  captureStorageManifest,
  readSealedRecipeManifest,
  prepareProgramCaptureSet,
  verifyRetainedProgramCaptures,
  type ProgramCaptureOutcome,
} from "./sealed-replay.ts";
import { within } from "../../transaction-bridge.ts";

const MIN_DOCUMENT_CHARGE_BYTES = 32 * 1024;
const MAX_PURGE_DOCUMENTS = 32;
const SEQUENCE_RESULT_POSITION = 3;
const LEGACY_SEQUENCE_SLOT_BYTES = 512 * 1024;
const SEQUENCE_SLOT_BYTES = Math.ceil(SEQUENCE_BODY_BYTES / SEQUENCE_RESULT_POSITION);
type Manifest = NonNullable<ReturnType<typeof readSealedRecipeManifest>>;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type ProgramCapture = {
  result: RecipeProgramResult;
  outcome: ProgramCaptureOutcome;
  verification?: RecipeProgramResult;
};

export type CaptureAttempt = { id: string; owner: string; updatedAt: Date };

export const RECIPE_WORKER_LABEL = "runtime:recipe-importer";
async function lockCaptureAttempt(
  tx: Prisma.TransactionClient,
  scope: { sourceId: string; revision: number; editionId: string },
  attempt: { id: string; owner: string; updatedAt: string },
  recordedAt: string,
) {
  // Lock the selection first, as the claim transaction does. A historical pin alone does not grant writes.
  const [pin] = await tx.$queryRaw<{ claimedAt: Date; generation: number }[]>`
    SELECT pin."claimedAt", pin."generation"
    FROM "RecipeAttemptPin" pin JOIN "ImporterRecipeActivation" selection ON selection."sourceId" = pin."sourceId"
    WHERE pin.id = ${attempt.id} AND pin."sourceId" = ${scope.sourceId} AND pin.revision = ${scope.revision}
      AND selection.revision = pin.revision AND selection.generation = pin.generation
    FOR SHARE OF selection
  `;
  if (!pin) throw new Error("Recipe capture attempt is no longer active");

  // Test database wall time after the source and current edition locks have been acquired.
  const [lease] = await tx.$queryRaw<{ active: boolean }[]>`
    WITH locked AS MATERIALIZED (
      SELECT source."leaseExpiresAt" AS expires
      FROM "FestivalSource" source JOIN "FestivalEdition" edition ON edition.id = source."editionId"
      WHERE source.id = ${scope.sourceId} AND edition.id = ${scope.editionId}
        AND ${importedEditionSql("edition")} AND edition.year = source."editionYear"
        AND edition."festivalId" = source."festivalId"
        AND source.enabled AND source."configurationBackfilledAt" IS NOT NULL
        AND source."leaseRecipeAttemptId" = ${attempt.id} AND source."leaseOwner" = ${attempt.owner}
        AND source."leaseRecipeRevision" = ${scope.revision} AND source."leaseRecipeGeneration" = ${pin.generation}
        AND source."updatedAt" = (${attempt.updatedAt}::timestamptz AT TIME ZONE 'UTC')
      FOR SHARE OF source, edition
    )
    SELECT expires > (clock_timestamp() AT TIME ZONE 'UTC')
      AND expires > (${recordedAt}::timestamptz AT TIME ZONE 'UTC') AS active
    FROM locked
  `;
  if (!lease?.active) throw new Error("Recipe capture attempt is no longer active");
  return pin.claimedAt.toISOString();
}

/** Resolve the immutable pair from the live claim before spending any origin budget. */
export async function readWorkerProgramDraft(
  db: PrismaClient,
  scope: { sourceId: string; revision: number },
  attempt: CaptureAttempt,
) {
  const identity = { ...attempt, updatedAt: attempt.updatedAt.toISOString() };
  return db.$transaction(
    async (tx) => {
      const draft = await loadApplicableStoredRecipeDraft(await within(tx), scope);
      await lockCaptureAttempt(
        tx,
        { ...scope, editionId: draft.editionId },
        identity,
        identity.updatedAt,
      );
      return draft;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

async function isVerifiedProgramControl(
  tx: Prisma.TransactionClient,
  scope: { sourceId: string; revision: number; editionId: string },
  attemptId: string,
  program: ProgramCapture,
) {
  if (program.outcome.status === "failed" || program.result.status !== "parsed") return false;
  const pin = await tx.recipeAttemptPin.findUnique({
    where: { id: attemptId, sourceId: scope.sourceId, revision: scope.revision },
    select: { catalogueContext: true },
  });
  const context = pin && decodeRecipeCatalogueContext(pin.catalogueContext, scope.editionId);
  if (program.outcome.status === "dates") return context?.version === 4;
  if (program.outcome.status === "candidate")
    return !program.outcome.diagnostic && (context?.version === 4 || context?.version === 5);
  const { candidate } = program.result.value;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
  return (
    context?.version === 3 &&
    context.startDate !== null &&
    context.endDate !== null &&
    context.startDate === candidate.startDate &&
    context.endDate === candidate.endDate
  );
}

/** Only a worker holding the exact live claim may retain its own acquisition and program result. */
export async function storeWorkerRecipeCaptures(
  db: PrismaClient,
  { sourceId, revision }: { sourceId: string; revision: number },
  captures: readonly Capture[],
  attempt: CaptureAttempt,
  acquisition: readonly CaptureAcquisition[],
  program: ProgramCapture,
  chainProof?: ProgramHtmlChainProof,
) {
  const receipts = captureAcquisition.array().parse(acquisition);
  const lease = { ...attempt, updatedAt: attempt.updatedAt.toISOString() };
  const recordedAt = new Date();
  const now = recordedAt.toISOString();

  return db.$transaction(
    async (tx) => {
      const { binding, recipe, editionId } = await loadApplicableStoredRecipeDraft(
        await within(tx),
        {
          sourceId,
          revision,
        },
      );
      const payload = serializeCapturedProgramResult(program);
      if (payload === null) throw new Error("Executable capture result exceeds its storage limit");
      // A verified observation may be the next repair control after protected review.
      const control = await isVerifiedProgramControl(
        tx,
        { sourceId, revision, editionId },
        lease.id,
        program,
      );
      const maxRetention = control
        ? MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS
        : MAX_RECIPE_CAPTURE_RETENTION_MS;
      const expiresAt = new Date(
        control
          ? Math.min(
              recordedAt.getTime(),
              ...captures.map(({ observedAt }) => Date.parse(captureTimestamp.parse(observedAt))),
            ) + maxRetention
          : recordedAt.getTime() + maxRetention - 60 * 60_000,
      );
      if (expiresAt <= recordedAt) throw new Error("Capture expiry must be in the future");
      const {
        manifest,
        sha256,
        captures: validated,
      } = prepareProgramCaptureSet(
        binding,
        recipe,
        captures,
        expiresAt.toISOString(),
        receipts,
        { payload, outcome: program.outcome },
        chainProof,
      );
      if (
        manifest.documents.some(
          ({ observedAt }) =>
            observedAt > now || expiresAt.getTime() - Date.parse(observedAt) > maxRetention,
        )
      ) {
        throw new Error("Capture timestamps are outside the retention window");
      }
      const claimedAt = await lockCaptureAttempt(tx, { sourceId, revision, editionId }, lease, now);
      if (manifest.documents.some(({ observedAt }) => observedAt < claimedAt)) {
        throw new Error("Capture inputs predate the recipe claim");
      }
      return insertCapturePayload(
        tx,
        {
          sourceId,
          revision,
          recordedAt,
          pinId: lease.id,
          recordedBy: RECIPE_WORKER_LABEL,
          expiresAt,
          manifest,
          manifestSha256: sha256,
        },
        validated,
        payload,
      );
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

function payloadCharge(rows: readonly { body: Uint8Array }[]) {
  return rows.reduce(
    (sum, { body }) => sum + Math.max(body.byteLength, MIN_DOCUMENT_CHARGE_BYTES),
    0,
  );
}

// The sealed total uniquely selects the layout, including both historical chunk widths.
export function sequenceSlotBytes(total: number) {
  if (total <= SEQUENCE_RESULT_POSITION * LEGACY_SEQUENCE_SLOT_BYTES)
    return LEGACY_SEQUENCE_SLOT_BYTES;
  const intermediate = 2 * LEGACY_SEQUENCE_SLOT_BYTES;
  return total <= SEQUENCE_RESULT_POSITION * intermediate ? intermediate : SEQUENCE_SLOT_BYTES;
}

/** Expected physical rows for a worker capture, including its mandatory result. */
export function programBodyCount(manifest: {
  pageSequence?: true;
  documents: readonly { bytes: number }[];
}) {
  if (!manifest.pageSequence) return manifest.documents.length + 1;
  const total = manifest.documents.reduce((sum, page) => sum + page.bytes, 0);
  return Math.ceil(total / sequenceSlotBytes(total)) + 1;
}

function packPages(captures: readonly Capture[], lengths: readonly number[]) {
  const total = lengths.reduce((sum, bytes) => sum + bytes, 0);
  if (!total || total > SEQUENCE_BODY_BYTES) throw new Error("Invalid page payload length");
  // Encode once into the backing buffer shared by all slots, even across a UTF-8 boundary.
  const raw = Buffer.alloc(total);
  let offset = 0;
  for (const [index, { body }] of captures.entries()) {
    const written = raw.write(body, offset, "utf8");
    if (written !== lengths[index]) throw new Error("Invalid page payload length");
    offset += written;
  }
  const slot = sequenceSlotBytes(raw.length);
  const chunks = [];
  for (let start = 0; start < raw.length; start += slot) {
    chunks.push({
      position: chunks.length,
      body: raw.subarray(start, start + slot),
    });
  }
  return chunks;
}

export class CaptureQuotaError extends Error {
  readonly quota: "source" | "global";

  constructor(quota: "source" | "global") {
    super("Recipe capture storage quota exceeded");
    this.quota = quota;
  }
}

type CaptureRunInput = Omit<
  Prisma.ImporterRecipeCaptureRunUncheckedCreateInput,
  "bodies" | "manifest"
> & {
  manifest: Manifest;
};

async function checkCaptureQuota(
  tx: Prisma.TransactionClient,
  run: CaptureRunInput,
  charge: number,
) {
  // Keep the row floor and the original document floor, even when many pages share a slot.
  // In the compact v3 tuple the first member is the page length in bytes.
  const [usage] = await tx.$queryRaw<{ charged: bigint; sourceCharged: bigint }[]>`
    WITH bodies AS (
      SELECT "runId", position, GREATEST(octet_length(body), ${MIN_DOCUMENT_CHARGE_BYTES}::integer) AS bytes
      FROM "ImporterRecipeCaptureBody"
    ), retained AS (
      SELECT "runId", SUM(bytes) AS physical, SUM(bytes) FILTER (WHERE position = ${SEQUENCE_RESULT_POSITION}) AS result
      FROM bodies GROUP BY "runId"
    ), charges AS (
      SELECT run."sourceId", CASE WHEN manifest -> 'pageSequence' = 'true'::jsonb AND physical > COALESCE(result, 0)
        THEN GREATEST(physical, COALESCE(result, 0) + (
          SELECT SUM(GREATEST((page ->> 0)::integer, ${MIN_DOCUMENT_CHARGE_BYTES}::integer))
          FROM jsonb_array_elements(manifest -> 'documents') AS page
        ))
        ELSE physical END AS bytes
      FROM retained JOIN "ImporterRecipeCaptureRun" run ON run.id = retained."runId"
    )
    SELECT COALESCE(SUM(bytes), 0)::bigint AS charged,
      COALESCE(SUM(bytes) FILTER (WHERE "sourceId" = ${run.sourceId}), 0)::bigint AS "sourceCharged"
    FROM charges
  `;
  if (!usage || typeof usage.charged !== "bigint" || typeof usage.sourceCharged !== "bigint")
    throw new Error("Missing recipe capture usage");
  if (usage.charged + BigInt(charge) > BigInt(CAPTURE_QUOTA_BYTES))
    throw new CaptureQuotaError("global");
  // Only storeApprovedProgramControl can supply an unpinned run. Count all prior revisions.
  const control = run.pinId == null && !run.manifest.programResult;
  const sourceLimit = SOURCE_CAPTURE_BYTES + (control ? SOURCE_CONTROL_RESERVE_BYTES : 0);
  if (usage.sourceCharged + BigInt(charge) > BigInt(sourceLimit))
    throw new CaptureQuotaError("source");
}

async function insertCapturePayload(
  tx: Prisma.TransactionClient,
  run: CaptureRunInput,
  captures: readonly Capture[],
  programPayload?: string,
) {
  const sequence = run.manifest.pageSequence;
  const lengths = captures.map(({ body }) => Buffer.byteLength(body));
  const bodies = sequence
    ? packPages(captures, lengths)
    : captures.map(({ body }, position) => ({ position, body: Buffer.from(body, "utf8") }));
  const logical = lengths.reduce(
    (sum, bytes) => sum + Math.max(bytes, MIN_DOCUMENT_CHARGE_BYTES),
    0,
  );
  let charge = Math.max(payloadCharge(bodies), logical);
  if (programPayload !== undefined) {
    const position = sequence ? SEQUENCE_RESULT_POSITION : captures.length;
    const result = { position, body: Buffer.from(programPayload, "utf8") };
    bodies.push(result);
    charge += payloadCharge([result]);
  }
  await checkCaptureQuota(tx, run, charge);
  return tx.importerRecipeCaptureRun.create({
    data: { ...run, manifest: captureStorageManifest(run.manifest), bodies: { create: bodies } },
    select: { id: true, manifestSha256: true, expiresAt: true },
  });
}

/** Retain the verified selection input within the activation transaction. */
export async function storeApprovedProgramControl(
  tx: Prisma.TransactionClient,
  { sourceId, draft, actorId }: { sourceId: string; draft: StoredProgramDraft; actorId: string },
  captures: readonly Capture[],
  acquisition: readonly CaptureAcquisition[],
  now: string,
  chainProof?: ProgramHtmlChainProof,
) {
  if (
    !validNativeProgramCount(draft.binding, captures.length) ||
    captures.some(({ observedAt }) => observedAt > now)
  )
    throw new Error("Approved program control is outside the retention window");
  const expiresAt = new Date(
    Math.min(...captures.map(({ observedAt }) => Date.parse(observedAt))) +
      MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS,
  );
  if (expiresAt <= new Date(now))
    throw new Error("Approved program control is outside the retention window");
  const sealed = prepareProgramCaptureSet(
    draft.binding,
    draft.recipe,
    captures,
    expiresAt.toISOString(),
    acquisition,
    undefined,
    chainProof,
  );
  return insertCapturePayload(
    tx,
    {
      sourceId,
      revision: draft.revision,
      recordedBy: actorId,
      recordedAt: new Date(now),
      expiresAt,
      manifest: sealed.manifest,
      manifestSha256: sealed.sha256,
    },
    sealed.captures,
  );
}

/** Read the worker's immutable input for executable replay outside the transaction. */
export async function readWorkerProgramCaptures(
  tx: Prisma.TransactionClient,
  id: string,
  worker: CaptureAttempt,
  now: string,
) {
  return readProgramCaptureEvidence(tx, { id, worker }, now);
}

export async function readProgramCaptureEvidence(
  tx: Prisma.TransactionClient,
  key: { id: string } & ({ worker: CaptureAttempt } | { actorId: string } | { sourceId: string }),
  now: string,
) {
  if ("actorId" in key) await requireRecipeAdministrator(await within(tx), key.actorId);
  const where =
    "worker" in key
      ? workerCaptures(key.id, key.worker, now)
      : {
          id: key.id,
          recordedBy: RECIPE_WORKER_LABEL,
          ...("sourceId" in key && { sourceId: key.sourceId }),
        };
  const stored = await loadCaptureEnvelope(tx, where, now);
  if (stored.status !== "loaded") return stored;
  const { run, catalogueContext, manifest, captures, programPayload } = stored;
  const verified = await verifyRetainedProgramCaptures(
    run.draft.binding,
    run.draft.recipe,
    run.manifestSha256,
    manifest,
    captures,
    now,
    programPayload,
  );
  if (verified.status !== "verified") return verified;
  const { programResult, programOutcome } = verified;
  if (!programResult || !programOutcome || !run.pin) return { status: "invalid" as const };
  return {
    ...verified,
    programResult,
    programOutcome,
    draft: run.draft,
    manifestSha256: run.manifestSha256,
    expiresAt: run.expiresAt,
    catalogueContext,
    attempt: {
      ...run.pin,
      editionId: run.draft.editionId,
      claimedAt: run.pin.claimedAt.toISOString(),
      catalogueContext,
    },
  };
}

/** Read the one initial control referenced by the exact selected program approval. */
export async function readApprovedProgramControl(
  tx: Prisma.TransactionClient,
  {
    id,
    sourceId,
    draft,
    manifestSha256,
    expiresAt,
  }: {
    id: string;
    sourceId: string;
    draft: StoredProgramDraft;
    manifestSha256: string;
    expiresAt: string;
  },
  now: string,
) {
  const stored = await loadCaptureEnvelope(
    tx,
    {
      id,
      sourceId,
      revision: draft.revision,
      manifestSha256,
    },
    now,
  );
  if (
    stored.status !== "loaded" ||
    stored.run.pin !== null ||
    stored.run.expiresAt.toISOString() !== expiresAt ||
    stored.manifest.programResult ||
    !validNativeProgramCount(draft.binding, stored.manifest.documents.length)
  )
    return null;
  const verified = await verifyRetainedProgramCaptures(
    draft.binding,
    draft.recipe,
    manifestSha256,
    stored.manifest,
    stored.captures,
    now,
  );
  if (verified.status !== "verified" || draft.programSha256 !== verified.programSha256) return null;
  return {
    captures: verified.captures,
    document: stored.manifest.documents[0],
    ...(verified.chainProof && { chainProof: verified.chainProof }),
  };
}

function workerCaptures(id: string, worker: CaptureAttempt, now: string) {
  if (!worker.id || !worker.owner) throw new Error("Recipe worker replay requires a claim");
  return {
    id,
    pinId: worker.id,
    recordedBy: RECIPE_WORKER_LABEL,
    pin: {
      liveLease: {
        is: {
          leaseOwner: worker.owner,
          updatedAt: worker.updatedAt,
          leaseExpiresAt: { gt: new Date(now) },
        },
      },
    },
  };
}

async function loadCaptureEnvelope(
  db: Pick<Prisma.TransactionClient, "importerRecipeCaptureRun" | "importerRecipeCaptureBody">,
  where: Prisma.ImporterRecipeCaptureRunWhereUniqueInput,
  now: string,
) {
  const readAt = new Date(captureTimestamp.parse(now));
  const { id } = where;
  if (!id) throw new Error("Recipe replay requires a capture ID");
  const run = await db.importerRecipeCaptureRun.findUnique({
    where,
    select: {
      recordedAt: true,
      expiresAt: true,
      manifest: true,
      manifestSha256: true,
      draft: { select: { binding: true, recipe: true, editionId: true } },
      pin: {
        select: {
          id: true,
          sourceId: true,
          revision: true,
          generation: true,
          claimedAt: true,
          catalogueContext: true,
        },
      },
    },
  });
  if (!run) return { status: "unavailable" as const, reason: "missingManifest" as const };
  const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
  if (!manifest || manifest.expiresAt !== run.expiresAt.toISOString() || readAt < run.recordedAt) {
    return { status: "invalid" as const };
  }
  if (readAt >= run.expiresAt)
    return { status: "unavailable" as const, reason: "expired" as const };

  const editionId = run.draft.editionId;
  const context = run.pin?.catalogueContext ?? null;
  const catalogueContext =
    context === null ? null : decodeRecipeCatalogueContext(context, editionId);
  if (context !== null && catalogueContext === null) return { status: "invalid" as const };

  const rows = await db.importerRecipeCaptureBody.findMany({
    where: { runId: id },
    select: { position: true, body: true },
  });
  const payload = decodeRecipeCapturePayload(manifest, rows);
  if (!payload) return { status: "invalid" as const };
  return { status: "loaded" as const, run, manifest, catalogueContext, ...payload };
}

type PayloadRow = { position: number; body: Uint8Array };

function decodePages(manifest: Manifest, rows: readonly PayloadRow[]) {
  const { documents, programResult } = manifest;
  const total = documents.reduce((sum, { bytes }) => sum + bytes, 0);
  const slot = sequenceSlotBytes(total);
  const count = Math.ceil(total / slot);
  if (!total || total > SEQUENCE_BODY_BYTES || rows.length !== count + Number(!!programResult))
    return null;
  const slots = new Map(rows.map(({ position, body }) => [position, body]));
  const parts = [];
  for (let i = 0; i < count; i++) {
    const part = slots.get(i);
    if (!part || part.byteLength !== Math.min(slot, total - i * slot)) return null;
    parts.push(part);
  }
  // A chunk can split a UTF-8 code point. Decode each original only after reassembling the bytes.
  const raw = Buffer.concat(parts);
  const captures: Capture[] = [];
  let programPayload: string | undefined;
  try {
    let offset = 0;
    for (const { url, format, observedAt, bytes, sha256 } of documents) {
      const body = utf8.decode(raw.subarray(offset, offset + bytes));
      if (sha256Text(body) !== sha256) return null;
      captures.push({ url, format, observedAt, body });
      offset += bytes;
    }
    if (programResult) {
      const result = slots.get(SEQUENCE_RESULT_POSITION);
      if (result?.byteLength !== programResult.bytes) return null;
      programPayload = utf8.decode(result);
      if (sha256Text(programPayload) !== programResult.sha256) return null;
    }
    return { captures, programPayload };
  } catch {
    return null;
  }
}

export function decodeRecipeCapturePayload(manifest: Manifest, rows: readonly PayloadRow[]) {
  if (manifest.pageSequence) return decodePages(manifest, rows);
  const captures: Capture[] = [];
  let programPayload: string | undefined;
  for (const { position, body } of rows) {
    try {
      if (manifest.programResult && position === manifest.documents.length) {
        programPayload = utf8.decode(body);
        continue;
      }
      const doc = manifest.documents[position];
      if (!doc) return null;
      captures.push({
        url: doc.url,
        format: doc.format,
        observedAt: doc.observedAt,
        body: utf8.decode(body),
      });
    } catch {
      return null;
    }
  }

  return { captures, programPayload };
}

/**
 * Native due-worker maintenance: reclaim a bounded number of expired bodies under the database clock.
 * The run manifest and pinned draft remain available for audit.
 */
export async function purgeDueRecipeCaptureBodies(db: PrismaClient) {
  // Concurrent batches claim disjoint body rows. Do not lock or change run manifests.
  const count = await db.$executeRaw`
    WITH due AS (
      SELECT body."runId", body."position"
      FROM "ImporterRecipeCaptureBody" body
      JOIN "ImporterRecipeCaptureRun" run ON run."id" = body."runId"
      WHERE run."expiresAt" <= (statement_timestamp() AT TIME ZONE 'UTC')
      ORDER BY run."expiresAt", body."runId", body."position"
      LIMIT ${MAX_PURGE_DOCUMENTS}
      FOR UPDATE OF body SKIP LOCKED
    )
    DELETE FROM "ImporterRecipeCaptureBody" body USING due
    WHERE body."runId" = due."runId" AND body."position" = due."position"
  `;
  return { count };
}
