import { pathToFileURL } from "node:url";
import { or } from "@prisma/orm-postgres/orm-client";
import type { Database } from "../lib/database.ts";
import { artistBatch } from "../lib/catalog/artist-batch.ts";
import {
  setlistKey,
  setlistKeyPrefix,
  setlistRetentionMs,
} from "../lib/catalog/artist-setlists.ts";
import { jobFailureReason } from "../lib/catalog/job-failure.ts";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import {
  fetchRecentSetlists,
  InvalidRecentSetlists,
  RecentSetlistRateLimit,
  RecentSetlistUnavailable,
  reserveRecentSetlistRead,
  verifiedSetlistMbid,
} from "../lib/catalog/recent-setlists.ts";
import { setlistCheckDays } from "../lib/domain/artist.ts";

const dayMs = 86_400_000;

/** Reads the set lists of due artists: coming festival appearances first, then the oldest check. */
export async function refreshArtistSetlists({
  database,
  lease,
  apiKey = process.env.SETLIST_API_KEY,
  request = fetch,
  now = () => new Date(),
  wait = () => new Promise<void>((resolve) => setTimeout(resolve, 1_100)),
  // Hourly runs use at most 480 requests a day. The playlist features share the key and its limit.
  maxRequests = 20,
}: {
  database: Database;
  lease: Pick<Awaited<ReturnType<typeof claimOperationalState>>, "payload" | "save">;
  apiKey?: string;
  request?: typeof fetch;
  now?: () => Date;
  wait?: () => Promise<void>;
  maxRequests?: number;
}) {
  const { Artist, FestivalEdition, OperationalState } = database.orm.public;
  const today = now().toISOString().slice(0, 10);
  const coming = await FestivalEdition.where({ recordState: "CURRENT" })
    .where(({ endDate }) => or(endDate.isNull(), endDate.gte(today)))
    .select("id")
    .include("lineup", (entry) => entry.where({ status: "ANNOUNCED" }).select("artistId"))
    .all();
  const appearing = new Set(coming.flatMap(({ lineup }) => lineup.map(({ artistId }) => artistId)));
  const rows = await Artist.select("id", "identityState")
    .include("identities")
    .orderBy((artist) => artist.slug.asc())
    .all();
  const stored = OperationalState.where((state) => state.key.like(`${setlistKeyPrefix}%`));
  const expired = new Date(now().getTime() - setlistRetentionMs);
  await stored.where((state) => state.updatedAt.lt(expired)).deleteAndCount();
  const checks = await stored.select("key", "updatedAt").all();
  const checkedAt = new Map(checks.map(({ key, updatedAt }) => [key, updatedAt]));
  const artists = rows.map((artist) => {
    const mbid = verifiedSetlistMbid(artist);
    const key = mbid && setlistKey(artist.id, mbid);
    return { ...artist, mbid, key, checkedAt: key ? checkedAt.get(key) : undefined };
  });
  const { failedChecks = {} } = lease.payload as { failedChecks?: Record<string, string> };
  const batch = artistBatch({
    artists,
    checkedAt: (artist) => artist.checkedAt,
    failedChecks,
    maxRequests,
  });
  const within = (time: Date | string | undefined, days: number) =>
    time !== undefined && now().getTime() - new Date(time).getTime() < days * dayMs;
  // A playlist request can hold the shared slot for about a second per read.
  const takeSlot = async () => {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await reserveRecentSetlistRead(database, now())) return;
      await wait();
    }
    throw new RecentSetlistUnavailable("Setlist request slot is busy");
  };

  const summary = {
    total: artists.length,
    updated: 0,
    failed: 0,
    fresh: 0,
    waiting: 0,
    deferred: 0,
    skipped: { noMusicBrainzIdentity: 0, unverifiedIdentity: 0, conflictingIdentity: 0 },
    stopped: (apiKey ? null : "missingKey") as
      null | "missingKey" | "requestLimit" | "rateLimit" | "unavailable",
  };
  for (const artist of batch.artists.toSorted(
    (a, b) => Number(appearing.has(b.id)) - Number(appearing.has(a.id)),
  )) {
    const { id, mbid, key } = artist;
    if (!mbid || !key) {
      if (!artist.identities.some(({ provider }) => provider === "musicbrainz"))
        summary.skipped.noMusicBrainzIdentity++;
      else if (artist.identityState !== "LINKED") summary.skipped.unverifiedIdentity++;
      else summary.skipped.conflictingIdentity++;
      continue;
    }
    if (within(artist.checkedAt, setlistCheckDays)) {
      summary.fresh++;
      continue;
    }
    // Hourly repeats of a failed check would use up the requests of the other artists.
    if (within(failedChecks[id], 1)) {
      summary.waiting++;
      continue;
    }
    if (summary.stopped || !apiKey) {
      summary.deferred++;
      continue;
    }
    let evidence;
    let requested = false;
    try {
      await takeSlot();
      requested = batch.startRequest(artist, now());
      if (!requested) {
        summary.stopped = "requestLimit";
        summary.deferred++;
        continue;
      }
      const identity = { catalogueId: id, setlistMbid: mbid };
      evidence = await fetchRecentSetlists(database, identity, { request, apiKey, now });
    } catch (error) {
      if (error instanceof RecentSetlistRateLimit) summary.stopped = "rateLimit";
      else if (error instanceof RecentSetlistUnavailable) summary.stopped = "unavailable";
      else if (!(error instanceof InvalidRecentSetlists)) throw error;
      // Without a request, for example during a pause, the artist stays due.
      if (requested) summary.failed++;
      else summary.deferred++;
      continue;
    }
    const check = { payload: evidence, updatedAt: new Date(evidence.checkedAt) };
    await OperationalState.upsert({
      create: { key, ...check },
      update: check,
      conflictOn: ["key"],
    });
    batch.stored(artist);
    summary.updated++;
  }
  const count = database.raw.sql`
    SELECT count(*)::int AS checked,
      count(*) FILTER (WHERE payload->'shows' <> '[]')::int AS "withShows"
    FROM "OperationalState" WHERE starts_with(key, ${setlistKeyPrefix})`;
  const [catalogue] = await database.query(
    count.returnsRow({ checked: "pg/int4@1", withShows: "pg/int4@1" }).build(),
  );
  const result = { ...summary, catalogue, finishedAt: now().toISOString() };
  await lease.save({ ...result, failedChecks: batch.failedChecks() });
  return result;
}

async function main() {
  const { db } = await import("../lib/db.ts");
  let lease;
  try {
    const { database } = await import("../lib/database.ts");
    lease = await claimOperationalState(database, "artist-setlists");
    console.log(JSON.stringify(await refreshArtistSetlists({ database, lease })));
  } finally {
    await lease?.release();
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => {
    console.error(`Set list refresh failed; stored set lists kept: ${jobFailureReason(error)}`);
    process.exitCode = 1;
  });
}
