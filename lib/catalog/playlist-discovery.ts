import { createHash } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import type { Database, DatabaseReader } from "../database.ts";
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
  tx: DatabaseReader,
  provider: PlaylistProvider,
  claim: PlaylistLease,
) {
  if (provider === "spotify") await assertSpotifyPlanCurrent(tx, claim);
}

export async function clearPlaylistDiscovery(
  database: Database,
  provider: PlaylistProvider,
  claim: PlaylistLease,
) {
  await withPlaylistRefreshLease(database, claim, async (tx) => {
    await assertPlanCurrent(tx, provider, claim);
    const { CatalogPlaylistRefresh, OperationalState } = tx.orm.public;
    const job = await CatalogPlaylistRefresh.where({ id: claim.id })
      .select("desiredPlan", "youtubePlan")
      .firstOrThrow();
    if (!(provider === "spotify" ? job.desiredPlan : job.youtubePlan))
      throw Error("Durable playlist plan required before scratch cleanup");
    await OperationalState.where({ key: scratchPrefix(provider) + claim.id }).deleteAll();
  });
}

/** Scratch is disposable; bound retention even when a newer publication means the
 * old job is never claimed again. Run from the existing provider timers, also idle.
 * Never touch plans/intents or a live job; CAS protects refreshed scratch. */
export async function prunePlaylistDiscovery(database: Database, provider: PlaylistProvider) {
  const prefix = scratchPrefix(provider);
  const cutoff = new Date(Date.now() - 7 * 86_400_000);
  const abandoned = database.raw.sql`
    SELECT scratch.key FROM "OperationalState" scratch
    LEFT JOIN "CatalogPlaylistRefresh" job ON scratch.key = ${prefix} || job.id
    WHERE starts_with(scratch.key, ${prefix})
      AND scratch."updatedAt" < ${cutoff.toISOString()}::timestamptz AT TIME ZONE 'UTC'
      AND (job.id IS NULL OR (job.status <> 'RUNNING' AND job."leaseOwner" IS NULL))
    ORDER BY scratch."updatedAt", scratch.key LIMIT 64`;
  for (const { key } of await database.query(abandoned.returnsRow({ key: "pg/text@1" }).build()))
    await database.transaction(async (tx) => {
      const { CatalogPlaylistRefresh, OperationalState } = tx.orm.public;
      const jobs = CatalogPlaylistRefresh.where({ id: key.slice(prefix.length) });
      const job = await jobs.select("festivalSlug").first();
      if (job) {
        const lock = tx.raw.sql`
          SELECT pg_try_advisory_xact_lock(210, hashtext(${job.festivalSlug})) AS locked`;
        const [{ locked }] = await tx.query(lock.returnsRow({ locked: "pg/bool@1" }).build());
        if (!locked) return;
        const current = await jobs.select("status", "leaseOwner").first();
        if (current?.status === "RUNNING" || current?.leaseOwner) return;
      }
      await OperationalState.where({ key })
        .where((scratch) => scratch.updatedAt.lt(cutoff))
        .deleteAll();
    });
}

/** Read-only discovery scratch, never a plan or write intent. Bound to exact inputs
 * and job; all durable changes use the existing edition/lease fence. */
export async function discoverPlaylistChunk(
  database: Database,
  provider: PlaylistProvider,
  claim: PlaylistLease,
  input: Record<string, unknown>,
  execute: (value: unknown) => Promise<unknown>,
) {
  const key = scratchPrefix(provider) + claim.id;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(canonical(input)))
    .digest("hex");
  const prior = await withPlaylistRefreshLease(database, claim, async (tx) => {
    await assertPlanCurrent(tx, provider, claim);
    return tx.orm.public.OperationalState.where({ key }).first();
  });
  // A stored plan is never replaced and an empty one can never be applied. The next run starts anew.
  const forget = () =>
    withPlaylistRefreshLease(database, claim, async (tx) => {
      await tx.orm.public.OperationalState.where({ key }).deleteAll();
    });
  const saved = prior?.payload as { fingerprint?: string; checkpoint?: JsonValue } | undefined;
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
  })) as Record<string, JsonValue>;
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
  await withPlaylistRefreshLease(database, claim, async (tx) => {
    await assertPlanCurrent(tx, provider, claim);
    const payload = { fingerprint, checkpoint: result.discoveryCheckpoint };
    await tx.orm.public.OperationalState.upsert({
      create: { key, payload },
      update: { payload },
      conflictOn: ["key"],
    });
  });
  throw Object.assign(new Error("Playlist discovery checkpoint saved"), {
    code: `${provider === "spotify" ? "SPOTIFY" : "YOUTUBE"}_DISCOVERY_CHECKPOINT`,
    retryAfterSeconds: result.retryAfterSeconds,
  });
}
