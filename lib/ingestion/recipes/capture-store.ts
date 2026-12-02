import { Prisma, type PrismaClient } from "@prisma/client";
import { compareRecipeCatalogue } from "./catalogue-comparison.ts";
import { decodeRecipeCatalogueContext, type RecipeCatalogueContext } from "./catalogue-context.ts";
import { captureTimestamp, type Capture } from "./capture.ts";
import { loadApplicableRecipeDraft, requireRecipeAdministrator } from "./drafts.ts";
import {
  readSealedRecipeManifest,
  replaySealedRecipe,
  prepareRecipeCaptureSet,
  type SealedRecipeReplayResult,
} from "./sealed-replay.ts";

const MAX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PAYLOAD_QUOTA_BYTES = 16 * 1024 * 1024;
const MIN_DOCUMENT_CHARGE_BYTES = 32 * 1024;
const MAX_PURGE_DOCUMENTS = 32;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type ReplayReader = Pick<
  Prisma.TransactionClient,
  "user" | "importerRecipeCaptureRun" | "importerRecipeCaptureBody"
>;

type CaptureAttempt = { id: string; owner: string; updatedAt: Date };

type HistoricalAttempt = {
  id: string;
  sourceId: string;
  editionId: string;
  revision: number;
  generation: number;
  claimedAt: string;
  catalogueContext: RecipeCatalogueContext | null;
  comparison: ReturnType<typeof compareRecipeCatalogue> | null;
};
type Replayed = Extract<SealedRecipeReplayResult, { status: "replayed" }>;
type StoredRecipeReplayResult =
  Exclude<SealedRecipeReplayResult, Replayed> | (Replayed & { attempt?: HistoricalAttempt });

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
        AND edition."recordState" = 'CURRENT' AND edition.year = source."editionYear"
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

/**
 * Internal capability. Only accept exact parser inputs from an approved public acquisition;
 * this store verifies binding and integrity, not whether the input is safe to retain.
 */
export async function storeRecipeCaptures(
  db: PrismaClient,
  scope: { sourceId: string; revision: number; actorId: string },
  captures: readonly Capture[],
  clock: { now: string; expiresAt: string },
  attempt?: CaptureAttempt,
) {
  const { sourceId, revision, actorId } = scope;
  const lease = attempt && {
    id: attempt.id,
    owner: attempt.owner,
    updatedAt: attempt.updatedAt.toISOString(),
  };
  const now = captureTimestamp.parse(clock.now);
  const expiry = captureTimestamp.parse(clock.expiresAt);
  const recordedAt = new Date(now);
  const expiresAt = new Date(expiry);
  if (expiresAt <= recordedAt) throw new Error("Capture expiry must be in the future");

  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, actorId);
      const { binding, recipe, editionId } = await loadApplicableRecipeDraft(tx, {
        sourceId,
        revision,
      });
      const {
        manifest,
        sha256,
        captures: validated,
      } = prepareRecipeCaptureSet(binding, recipe, captures, expiry);
      if (
        manifest.documents.length === 0 ||
        manifest.documents.some(
          ({ observedAt }) =>
            observedAt > now || expiresAt.getTime() - Date.parse(observedAt) > MAX_RETENTION_MS,
        )
      ) {
        throw new Error("Capture timestamps are outside the retention window");
      }
      // Count all retained payloads, including expired rows not yet purged. The read and
      // insert must share the serializable transaction so concurrent stores cannot oversubscribe.
      const [usage] = await tx.$queryRaw<{ charged: bigint }[]>`
        SELECT COALESCE(SUM(GREATEST(octet_length("body"), ${MIN_DOCUMENT_CHARGE_BYTES}::integer)), 0) AS charged
        FROM "ImporterRecipeCaptureBody"
      `;
      const charge = manifest.documents.reduce(
        (sum, { bytes }) => sum + Math.max(bytes, MIN_DOCUMENT_CHARGE_BYTES),
        0,
      );
      if (!usage || usage.charged + BigInt(charge) > BigInt(PAYLOAD_QUOTA_BYTES)) {
        throw new Error("Recipe capture storage quota exceeded");
      }
      if (lease) {
        const claimedAt = await lockCaptureAttempt(
          tx,
          { sourceId, revision, editionId },
          lease,
          now,
        );
        if (manifest.documents.some(({ observedAt }) => observedAt < claimedAt)) {
          throw new Error("Capture inputs predate the recipe claim");
        }
      }
      return tx.importerRecipeCaptureRun.create({
        data: {
          sourceId,
          revision,
          recordedAt,
          pinId: lease?.id,
          recordedBy: actorId,
          expiresAt,
          manifest,
          manifestSha256: sha256,
          bodies: {
            create: validated.map(({ body }, position) => ({
              position,
              body: Buffer.from(body, "utf8"),
            })),
          },
        },
        select: { id: true, manifestSha256: true, expiresAt: true },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/** Read-only replay. No transport, current binding lookup or ingestion writer is passed to the interpreter. */
export async function replayStoredRecipeCaptures(
  db: ReplayReader,
  key: { id: string; actorId: string },
  now: string,
): Promise<StoredRecipeReplayResult> {
  const readAt = new Date(captureTimestamp.parse(now));
  const { id, actorId } = key;
  await requireRecipeAdministrator(db, actorId);
  const run = await db.importerRecipeCaptureRun.findUnique({
    where: { id },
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
  if (!run) return { status: "unavailable", reason: "missingManifest" };
  const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
  if (!manifest || manifest.expiresAt !== run.expiresAt.toISOString() || readAt < run.recordedAt) {
    return { status: "invalid" };
  }
  if (readAt >= run.expiresAt) return { status: "unavailable", reason: "expired" };

  const editionId = run.draft.editionId;
  const context = run.pin?.catalogueContext ?? null;
  const catalogueContext =
    context === null ? null : decodeRecipeCatalogueContext(context, editionId);
  if (context !== null && catalogueContext === null) return { status: "invalid" };

  const rows = await db.importerRecipeCaptureBody.findMany({
    where: { runId: id },
    select: { position: true, body: true },
  });
  const captures: Capture[] = [];
  for (const { position, body } of rows) {
    const doc = manifest.documents[position];
    if (!doc) return { status: "invalid" };
    try {
      captures.push({
        url: doc.url,
        format: doc.format,
        observedAt: doc.observedAt,
        body: utf8.decode(body),
      });
    } catch {
      return { status: "invalid" };
    }
  }

  const replay = replaySealedRecipe(
    run.draft.binding,
    run.draft.recipe,
    run.manifestSha256,
    manifest,
    captures,
    now,
  );
  if (replay.status !== "replayed" || !run.pin) return replay;
  if (catalogueContext && catalogueContext.year !== replay.preview.editionYear) {
    return { status: "invalid" };
  }
  return {
    ...replay,
    attempt: {
      ...run.pin,
      editionId,
      claimedAt: run.pin.claimedAt.toISOString(),
      catalogueContext,
      comparison: catalogueContext
        ? compareRecipeCatalogue(replay.preview.observations, catalogueContext)
        : null,
    },
  };
}

/** Remove only expired payloads; the run manifest and pinned draft remain available for audit. */
export async function purgeExpiredRecipeCaptureBodies(
  db: PrismaClient,
  key: { id: string; actorId: string },
  now: string,
) {
  const expiry = new Date(captureTimestamp.parse(now));
  return db.$transaction(async (tx) => {
    await requireRecipeAdministrator(tx, key.actorId);
    return tx.importerRecipeCaptureBody.deleteMany({
      where: { runId: key.id, run: { expiresAt: { lte: expiry } } },
    });
  });
}

/** Reclaim a bounded number of expired bodies using a trusted clock, without touching audit records. */
export async function purgeExpiredRecipeCaptureBatch(
  db: PrismaClient,
  actor: { actorId: string },
  now: string,
  limit = MAX_PURGE_DOCUMENTS,
) {
  const cutoff = new Date(captureTimestamp.parse(now));
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PURGE_DOCUMENTS) {
    throw new Error("Invalid recipe capture purge batch limit");
  }
  return db.$transaction(async (tx) => {
    await requireRecipeAdministrator(tx, actor.actorId);
    // Concurrent batches claim disjoint body rows. Do not lock or change run manifests.
    const count = await tx.$executeRaw`
      WITH due AS (
        SELECT body."runId", body."position"
        FROM "ImporterRecipeCaptureBody" body
        JOIN "ImporterRecipeCaptureRun" run ON run."id" = body."runId"
        WHERE run."expiresAt" <= ${cutoff}
        ORDER BY run."expiresAt", body."runId", body."position"
        LIMIT ${limit}
        FOR UPDATE OF body SKIP LOCKED
      )
      DELETE FROM "ImporterRecipeCaptureBody" body USING due
      WHERE body."runId" = due."runId" AND body."position" = due."position"
    `;
    return { count };
  });
}
