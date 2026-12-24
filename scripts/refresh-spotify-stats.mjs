import { pathToFileURL } from "node:url";
import { verifiedSpotifyArtistId } from "../lib/artist-spotify-identity.ts";
import { artistBatch } from "../lib/catalog/artist-batch.ts";
import {
  spotifyArtistFetcher,
  refreshSpotifyArtistStats,
} from "../lib/catalog/artist-spotify-stats.ts";
import { isProviderPaused, pauseProvider } from "../lib/catalog/provider-pause.ts";
import {
  spotifyResolution,
  publishSpotifyIdentity,
} from "../lib/catalog/spotify-identity-publication.ts";

// Separate from MusicBrainz checkpoints: an old "completed" slug must not skip
// newly introduced metrics or an identity resolved after that checkpoint.
export async function runSpotifyStats({
  db,
  lease,
  fetchArtist = spotifyArtistFetcher(),
  now = () => new Date(),
  // Hourly runs of 200 requests can renew 4800 artists within the 24-hour freshness period.
  maxRequests = 200,
}) {
  const artists = await db.artist.findMany({
    include: { identities: true, links: true },
    orderBy: { slug: "asc" },
  });
  const batch = artistBatch({
    artists,
    checkedAt: (artist) => artist.spotifyStatsCheckedAt,
    failedChecks: lease.payload?.spotifyStatsRun?.failedChecks,
    maxRequests,
  });
  const state = await db.operationalState.findUnique({ where: { key: "artist-identities" } });
  const evidence = state?.payload?.artists ?? {};
  const summary = {
    total: artists.length,
    updated: 0,
    fresh: 0,
    unverified: 0,
    conflict: 0,
    unavailable: 0,
    linked: 0,
    deferred: 0,
    providerStopped: false,
  };
  for (const artist of batch.artists) {
    let id = verifiedSpotifyArtistId(artist);
    if (
      id &&
      artist.spotifyStatsArtistId === id &&
      artist.spotifyStatsCheckedAt &&
      now().getTime() - artist.spotifyStatsCheckedAt.getTime() < 86400000
    ) {
      summary.fresh++;
      continue;
    }
    const proof = !id && spotifyResolution(evidence[artist.name], artist.name);
    id ??= proof?.spotifyId;
    if (!id) {
      summary.unverified++;
      continue;
    }
    // The playlist job can store a pause during this run.
    summary.providerStopped ||= await isProviderPaused(db, "spotify");
    if (summary.providerStopped || !batch.startRequest(artist, now())) {
      summary.deferred++;
      continue;
    }
    let observation;
    try {
      observation = await fetchArtist(id);
    } catch (error) {
      summary.unavailable++;
      summary.providerStopped = !error.cause?.continueBatch;
      if (error.cause?.retryAfterMs) await pauseProvider(db, "spotify", error.cause.retryAfterMs);
      continue;
    }
    if (proof) {
      const result = await publishSpotifyIdentity(db, lease, artist.slug, observation);
      if (result === "conflict" || result === "unverified") {
        summary[result]++;
        continue;
      }
      if (result === "published") summary.linked++;
    }
    const result = await refreshSpotifyArtistStats({
      db,
      lease,
      slug: artist.slug,
      fetchArtist: async () => observation,
      now,
    });
    if (result === "updated") {
      summary.updated++;
      batch.stored(artist);
    } else if (result === "unavailable" || result === "unverified") summary[result]++;
  }
  // The summary is durable and contains no credentials or raw provider errors.
  const saved =
    await db.$executeRaw`UPDATE "OperationalState" SET payload = jsonb_set(payload, '{spotifyStatsRun}',
${JSON.stringify({
  ...summary,
  failedChecks: batch.failedChecks(),
  checkedAt: now().toISOString(),
})}::jsonb),
    "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC') WHERE key = ${lease.key} AND "leaseOwner" = ${lease.owner}
    AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')`;
  if (saved !== 1) throw new Error("Operational state lease lost");
  return summary;
}

const ownFailures = [
  "DATABASE_URL is required to connect",
  "connection_limit must be positive",
  "Invalid database parameter: connection_limit",
  "Invalid database parameter: connect_timeout",
  "Invalid database parameter: pool_timeout",
  "Operational task already running",
  "Operational state lease lost",
];

// Driver and network messages can contain connection details: log only their type and codes.
function failureReason(error) {
  if (ownFailures.includes(error?.message)) return error.message;
  const cause = error?.meta?.driverAdapterError?.cause;
  return [error?.name, error?.code, cause?.kind, cause?.originalCode]
    .filter((part) => /^\w+$/.test(part ?? ""))
    .join(" ");
}

async function main() {
  let db, lease;
  try {
    ({ db } = await import("../lib/db.ts"));
    const { claimOperationalState } = await import("../lib/catalog/operational-state.ts");
    lease = await claimOperationalState(db, "artist-enrichment");
    console.log(JSON.stringify(await runSpotifyStats({ db, lease })));
  } finally {
    await lease?.release();
    await db?.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => {
    console.error(`Spotify statistics refresh failed; snapshots retained: ${failureReason(error)}`);
    process.exitCode = 1;
  });
}
