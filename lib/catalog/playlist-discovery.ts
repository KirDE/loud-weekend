import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { playlistFailure } from "./playlist-failure.ts";
import type { PlaylistProvider } from "./playlist-provider-scope.ts";
import {
  assertSpotifyPlanCurrent,
  withPlaylistRefreshLease,
  type PlaylistLease,
} from "./playlist-queue.ts";

// Sort object keys recursively, but retain array order (lineup order is semantic).
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
const requestBytes = (input: Record<string, unknown>, checkpoint?: unknown) =>
  Buffer.byteLength(
    JSON.stringify({
      ...input,
      ...(checkpoint === undefined ? {} : { discoveryCheckpoint: checkpoint }),
    }),
  );
const scratchPrefix = (provider: PlaylistProvider) => `playlist-discovery:${provider}:v1:`;

/** Staging a YouTube plan checks for newer publications itself. */
async function assertPlanCurrent(
  tx: Prisma.TransactionClient,
  provider: PlaylistProvider,
  claim: PlaylistLease,
) {
  if (provider === "spotify") await assertSpotifyPlanCurrent(tx, claim);
}

export async function clearPlaylistDiscovery(
  db: PrismaClient,
  provider: PlaylistProvider,
  claim: PlaylistLease,
) {
  await withPlaylistRefreshLease(db, claim, async (tx) => {
    await assertPlanCurrent(tx, provider, claim);
    const job = await tx.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } });
    if (!(provider === "spotify" ? job.desiredPlan : job.youtubePlan))
      throw Error("Durable playlist plan required before scratch cleanup");
    await tx.operationalState.deleteMany({ where: { key: scratchPrefix(provider) + claim.id } });
  });
}

/** Scratch is disposable; bound retention even when a newer publication means the
 * old job is never claimed again. Run from the existing provider timers, also idle.
 * Never touch plans/intents or a live job; CAS protects refreshed scratch. */
export async function prunePlaylistDiscovery(db: PrismaClient, provider: PlaylistProvider) {
  const prefix = scratchPrefix(provider);
  const cutoff = new Date(Date.now() - 7 * 86_400_000);
  const rows = await db.$queryRaw<{ key: string }[]>`
    SELECT scratch.key FROM "OperationalState" scratch
    LEFT JOIN "CatalogPlaylistRefresh" job ON scratch.key = ${prefix} || job.id
    WHERE scratch.key LIKE ${prefix + "%"} AND scratch."updatedAt" < ${cutoff}
      AND (job.id IS NULL OR (job.status <> 'RUNNING' AND job."leaseOwner" IS NULL))
    ORDER BY scratch."updatedAt", scratch.key LIMIT 64`;
  for (const row of rows)
    await db.$transaction(async (tx) => {
      const id = row.key.slice(prefix.length);
      const job = await tx.catalogPlaylistRefresh.findUnique({
        where: { id },
        select: { festivalSlug: true },
      });
      if (job) {
        const [{ locked }] = await tx.$queryRaw<
          { locked: boolean }[]
        >`SELECT pg_try_advisory_xact_lock(210,hashtext(${job.festivalSlug})) AS locked`;
        if (!locked) return;
        const current = await tx.catalogPlaylistRefresh.findUnique({ where: { id } });
        if (current?.status === "RUNNING" || current?.leaseOwner) return;
      }
      await tx.operationalState.deleteMany({ where: { key: row.key, updatedAt: { lt: cutoff } } });
    });
}

/** Read-only discovery scratch, never a plan or write intent. Bound to exact inputs
 * and job; all durable changes use the existing edition/lease fence. */
export async function discoverPlaylistChunk(
  db: PrismaClient,
  provider: PlaylistProvider,
  claim: PlaylistLease,
  input: Record<string, unknown>,
  execute: (value: unknown) => Promise<unknown>,
) {
  const key = scratchPrefix(provider) + claim.id;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(canonical(input)))
    .digest("hex");
  const prior = await withPlaylistRefreshLease(db, claim, async (tx) => {
    await assertPlanCurrent(tx, provider, claim);
    return tx.operationalState.findUnique({ where: { key } });
  });
  // A stored plan is never replaced and an empty one can never be applied. The next run starts anew.
  const forget = () =>
    withPlaylistRefreshLease(db, claim, (tx) => tx.operationalState.deleteMany({ where: { key } }));
  const saved = prior?.payload as
    { fingerprint?: string; checkpoint?: Prisma.JsonValue } | undefined;
  if (
    requestBytes(input, saved?.fingerprint === fingerprint ? saved.checkpoint : undefined) >
    8 * 1024 * 1024
  )
    throw Error("Discovery request too large");
  const result = (await execute({
    ...input,
    ...(saved?.fingerprint === fingerprint ? { discoveryCheckpoint: saved.checkpoint } : {}),
  }).catch(async (error: unknown) => {
    if (playlistFailure("youtube_discovery", error).endsWith("=youtube_discovery_empty"))
      await forget();
    throw error;
  })) as Record<string, Prisma.JsonValue>;
  if (!result || typeof result !== "object") throw Error("Invalid discovery reply");
  if (!("discoveryCheckpoint" in result)) {
    if (result.track_count !== 0) return result;
    await forget();
    throw Object.assign(new Error("Spotify discovery found no tracks"), {
      code: "SPOTIFY_DISCOVERY_EMPTY",
    });
  }
  if (
    !result.discoveryCheckpoint ||
    Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024 ||
    requestBytes(input, result.discoveryCheckpoint) > 8 * 1024 * 1024
  )
    throw Error("Invalid discovery checkpoint");
  await withPlaylistRefreshLease(db, claim, async (tx) => {
    await assertPlanCurrent(tx, provider, claim);
    const payload = {
      fingerprint,
      checkpoint: result.discoveryCheckpoint,
    } as Prisma.InputJsonValue;
    await tx.operationalState.upsert({
      where: { key },
      create: { key, payload },
      update: { payload },
    });
  });
  throw Object.assign(new Error("Playlist discovery checkpoint saved"), {
    code: `${provider === "spotify" ? "SPOTIFY" : "YOUTUBE"}_DISCOVERY_CHECKPOINT`,
    retryAfterSeconds: result.retryAfterSeconds,
  });
}
