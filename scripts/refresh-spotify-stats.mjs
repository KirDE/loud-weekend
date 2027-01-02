import { pathToFileURL } from "node:url";
import { verifiedSpotifyArtistId } from "../lib/artist-spotify-identity.ts";
import { artistBatch } from "../lib/catalog/artist-batch.ts";
import {
  spotifyArtistFetcher,
  refreshSpotifyArtistStats,
} from "../lib/catalog/artist-spotify-stats.ts";
import { jobFailureReason } from "../lib/catalog/job-failure.ts";
import { claimOperationalState, saveLeasedState } from "../lib/catalog/operational-state.ts";
import { isProviderPaused, pauseProvider } from "../lib/catalog/provider-pause.ts";
import {
  spotifyResolution,
  publishSpotifyIdentity,
} from "../lib/catalog/spotify-identity-publication.ts";

// Separate from MusicBrainz checkpoints: an old "completed" slug must not skip
// newly introduced metrics or an identity resolved after that checkpoint.
export async function runSpotifyStats({
  database,
  lease,
  fetchArtist = spotifyArtistFetcher(),
  now = () => new Date(),
  // Hourly runs of 200 requests can renew 4800 artists within the 24-hour freshness period.
  maxRequests = 200,
}) {
  const { Artist, OperationalState } = database.orm.public;
  const artists = await Artist.orderBy((artist) => artist.slug.asc())
    .include("identities")
    .include("links")
    .all();
  const batch = artistBatch({
    artists,
    checkedAt: (artist) => artist.spotifyStatsCheckedAt,
    failedChecks: lease.payload?.spotifyStatsRun?.failedChecks,
    maxRequests,
  });
  const state = await OperationalState.where({ key: "artist-identities" }).first();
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
    summary.providerStopped ||= await isProviderPaused(database, "spotify");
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
      if (error.cause?.retryAfterMs)
        await pauseProvider(database, "spotify", error.cause.retryAfterMs);
      continue;
    }
    if (proof) {
      const result = await publishSpotifyIdentity(database, lease, artist.slug, observation);
      if (result === "conflict" || result === "unverified") {
        summary[result]++;
        continue;
      }
      if (result === "published") summary.linked++;
    }
    const result = await refreshSpotifyArtistStats({
      database,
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
  const spotifyStatsRun = {
    ...summary,
    failedChecks: batch.failedChecks(),
    checkedAt: now().toISOString(),
  };
  const { payload } = await OperationalState.where({ key: lease.key }).firstOrThrow();
  await saveLeasedState(database, lease, { ...payload, spotifyStatsRun });
  return summary;
}

async function main() {
  let db, lease;
  try {
    ({ db } = await import("../lib/db.ts"));
    const { database } = await import("../lib/database.ts");
    lease = await claimOperationalState(database, "artist-enrichment");
    console.log(JSON.stringify(await runSpotifyStats({ database, lease })));
  } finally {
    await lease?.release();
    await db?.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => {
    console.error(
      `Spotify statistics refresh failed; snapshots retained: ${jobFailureReason(error)}`,
    );
    process.exitCode = 1;
  });
}
