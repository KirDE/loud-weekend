import { Prisma, type PrismaClient } from "@prisma/client";
import { captureTimestamp, type Capture } from "./capture.ts";
import { loadApplicableRecipeDraft, requireRecipeAdministrator } from "./drafts.ts";
import {
  readSealedRecipeManifest,
  replaySealedRecipe,
  sealRecipeCaptures,
  type SealedRecipeReplayResult,
} from "./sealed-replay.ts";

const MAX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type ReplayReader = Pick<
  Prisma.TransactionClient,
  "user" | "importerRecipeCaptureRun" | "importerRecipeCaptureBody"
>;

/**
 * Internal capability. Only accept exact parser inputs from an approved public acquisition;
 * this store verifies binding and integrity, not whether the input is safe to retain.
 */
export async function storeRecipeCaptures(
  db: PrismaClient,
  scope: { sourceId: string; revision: number; actorId: string },
  captures: readonly Capture[],
  clock: { now: string; expiresAt: string },
) {
  const recordedAt = new Date(captureTimestamp.parse(clock.now));
  const expiresAt = new Date(captureTimestamp.parse(clock.expiresAt));
  if (expiresAt <= recordedAt) throw new Error("Capture expiry must be in the future");

  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, scope.actorId);
      const { sourceId, revision } = scope;
      const { binding, recipe } = await loadApplicableRecipeDraft(tx, { sourceId, revision });
      const { manifest, sha256 } = sealRecipeCaptures(binding, recipe, captures, clock.expiresAt);
      if (
        manifest.documents.length === 0 ||
        manifest.documents.some(
          ({ observedAt }) =>
            observedAt > clock.now ||
            expiresAt.getTime() - Date.parse(observedAt) > MAX_RETENTION_MS,
        )
      ) {
        throw new Error("Capture timestamps are outside the retention window");
      }
      const bodies = new Map(captures.map(({ url, body }) => [url, Buffer.from(body, "utf8")]));
      return tx.importerRecipeCaptureRun.create({
        data: {
          sourceId,
          revision,
          recordedAt,
          recordedBy: scope.actorId,
          expiresAt,
          manifest,
          manifestSha256: sha256,
          bodies: {
            create: manifest.documents.map(({ url }, position) => ({
              position,
              body: bodies.get(url)!,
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
): Promise<SealedRecipeReplayResult> {
  const readAt = new Date(captureTimestamp.parse(now));
  await requireRecipeAdministrator(db, key.actorId);
  const run = await db.importerRecipeCaptureRun.findUnique({
    where: { id: key.id },
    select: {
      recordedAt: true,
      expiresAt: true,
      manifest: true,
      manifestSha256: true,
      draft: { select: { binding: true, recipe: true } },
    },
  });
  if (!run) return { status: "unavailable", reason: "missingManifest" };
  const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
  if (!manifest || manifest.expiresAt !== run.expiresAt.toISOString() || readAt < run.recordedAt) {
    return { status: "invalid" };
  }
  if (readAt >= run.expiresAt) return { status: "unavailable", reason: "expired" };

  const rows = await db.importerRecipeCaptureBody.findMany({
    where: { runId: key.id },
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

  return replaySealedRecipe(
    run.draft.binding,
    run.draft.recipe,
    run.manifestSha256,
    manifest,
    captures,
    now,
  );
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
