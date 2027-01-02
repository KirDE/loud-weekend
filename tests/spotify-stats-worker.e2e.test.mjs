import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { spotifyArtistFetcher } from "../lib/catalog/artist-spotify-stats.ts";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import {
  spotifyResolution,
  publishSpotifyIdentity,
} from "../lib/catalog/spotify-identity-publication.ts";
import { runSpotifyStats } from "../scripts/refresh-spotify-stats.mjs";
const id = "1234567890123456789012";
const mb = "11111111-1111-4111-8111-111111111111";
const evidence = {
  name: "Synthetic",
  status: "linked",
  linked: [
    {
      spotify: { id, name: "Synthetic", url: `https://open.spotify.com/artist/${id}` },
      musicBrainz: {
        id: mb,
        name: "Synthetic",
        url: `https://musicbrainz.org/artist/${mb}`,
        spotifyUrls: [`https://open.spotify.com/artist/${id}`],
      },
    },
  ],
};
const observed = {
  id,
  type: "artist",
  name: "Synthetic",
  popularity: 70,
  followers: { total: 1234567 },
};

test("only one corroborated exact cross-provider match is publishable", () => {
  assert.equal(spotifyResolution(evidence, "Synthetic", observed).spotifyId, id);
  for (const change of [
    (x) => x.linked.push(x.linked[0]),
    (x) => (x.status = "ambiguous"),
    (x) => (x.linked[0].musicBrainz.spotifyUrls = []),
    (x) => (x.linked[0].spotify.name = "Homonym"),
    (x) => (x.linked[0].musicBrainz.name = "Other band"),
  ]) {
    const copy = structuredClone(evidence);
    change(copy);
    assert.equal(spotifyResolution(copy, "Synthetic", observed), null);
  }
  assert.equal(spotifyResolution(evidence, "Synthetic", { ...observed, name: "Other band" }), null);
});
const url = process.env.SPOTIFY_STATS_TEST_DATABASE_URL;
requireLocalDisposableDatabase(url, "SPOTIFY_STATS_TEST_DATABASE_URL");

async function removeFixtures(db) {
  await db.artist.deleteMany({
    where: { OR: [{ slug: "synthetic" }, { slug: { startsWith: "stats-batch-" } }] },
  });
  await db.operationalState.deleteMany({
    where: {
      OR: [
        { key: "artist-enrichment" },
        {
          key: "artist-identities",
          payload: { path: ["artists", "Synthetic", "name"], equals: evidence.name },
        },
      ],
    },
  });
}

test(
  "real DB: resolver proof → canonical identity → stats; MusicB" +
    "rainz completed checkpoint is irrelevant; fencing and confli" +
    "cts",
  async () => {
    const db = createPrismaClient({ url });
    let lease;
    try {
      await removeFixtures(db);
      await db.artist.create({
        data: {
          name: "Synthetic",
          slug: "synthetic",
          aliases: [],
          genres: [],
          identityState: "UNRESOLVED",
          topTracks: [],
          recentSetlists: [],
          freshness: {},
        },
      });
      await db.operationalState.create({
        data: { key: "artist-identities", payload: { artists: { Synthetic: evidence } } },
      });
      lease = await claimOperationalState(databaseOf(db), "artist-enrichment");
      await lease.save({
        work: { complete: false, completed: ["synthetic"] },
        cache: { synthetic: {} },
      });
      let calls = 0;
      const auditEntries = () =>
        db.adminAuditEntry.count({ where: { action: "ARTIST_SPOTIFY_IDENTITY_PUBLICATION" } });
      const auditCount = await auditEntries();
      const options = {
        database: databaseOf(db),
        lease,
        fetchArtist: async (requested) => {
          calls++;
          assert.equal(requested, id);
          return observed;
        },
      };
      const summary = await runSpotifyStats(options);
      assert.equal(summary.linked, 1);
      assert.equal(summary.updated, 1);
      const artist = await db.artist.findUniqueOrThrow({
        where: { slug: "synthetic" },
        include: { identities: true, links: true },
      });
      assert.equal(artist.spotifyPopularity, 70);
      assert.equal(artist.spotifyFollowers, 1234567n);
      assert.equal(artist.identityState, "LINKED");
      assert.equal(artist.identities[0].externalId, id);
      assert.equal(artist.links[0].verified, true);
      assert.equal(await auditEntries(), auditCount + 1);
      assert.equal((await runSpotifyStats(options)).fresh, 1);
      assert.equal(calls, 1);
      assert.equal(
        await publishSpotifyIdentity(databaseOf(db), lease, "synthetic", observed),
        "unchanged",
      );
      await db.artistIdentity.update({
        where: { artistId_provider: { artistId: artist.id, provider: "spotify" } },
        data: { externalId: "2234567890123456789012" },
      });
      assert.equal(
        await publishSpotifyIdentity(databaseOf(db), lease, "synthetic", observed),
        "conflict",
      );
      await db.operationalState.update({
        where: { key: lease.key },
        data: { leaseExpiresAt: new Date(0) },
      });
      await assert.rejects(
        publishSpotifyIdentity(databaseOf(db), lease, "synthetic", observed),
        /lease lost/,
      );
      assert.equal(
        (await db.operationalState.findUniqueOrThrow({ where: { key: lease.key } })).payload.work
          .completed[0],
        "synthetic",
      );
    } finally {
      await lease?.release();
      await removeFixtures(db);
      await db.$disconnect();
    }
  },
);

const failedJob = (databaseUrl) => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/refresh-spotify-stats.mjs"],
    { encoding: "utf8", env: { ...process.env, DATABASE_URL: databaseUrl } },
  );
  assert.equal(status, 1);
  assert.equal(stdout, "");
  return stderr;
};

test("a failed run logs its reason without connection details", () => {
  const log = failedJob("postgresql://stats-user:stats-secret@127.0.0.1:1/stats-database");
  assert.match(log, /^Spotify statistics refresh failed; snapshots retained: [\w ]+\n$/);
  assert.match(log, /SqlConnectionError ECONNREFUSED/);
  assert.doesNotMatch(log, /stats-|127\.0\.0\.1/);
  assert.equal(
    failedJob("postgresql://127.0.0.1:1/stats-database?connection_limit=stats-secret"),
    "Spotify statistics refresh failed; snapshots retained: " +
      "Invalid database parameter: connection_limit\n",
  );
});

test("real DB: artists are checked in bounded batches, oldest check first", async () => {
  const db = createPrismaClient({ url });
  const hour = 3_600_000;
  const start = Date.parse("2026-12-20T12:00:00Z");
  const range = (from, to) =>
    Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => (from < to ? from + i : from - i));
  const artistId = (index) => `stats-batch-${String(index).padStart(4, "0")}`;
  const spotifyId = (index) => String(index).padStart(22, "0");
  const indexes = range(0, 69);
  // Each run claims the lease again and uses the real fetcher, as the hourly job does.
  const run = async (hours, { status = () => 200, ...options } = {}) => {
    const requested = [];
    const transport = async (address) => {
      if (address.endsWith("/api/token")) return Response.json({ access_token: "synthetic" });
      const requestedId = address.split("/").at(-1);
      requested.push(Number(requestedId));
      return Response.json(
        { ...observed, id: requestedId },
        { status: status(Number(requestedId)) },
      );
    };
    const lease = await claimOperationalState(databaseOf(db), "artist-enrichment");
    try {
      const summary = await runSpotifyStats({
        database: databaseOf(db),
        lease,
        fetchArtist: spotifyArtistFetcher(transport, () => ({ clientId: "id", secret: "key" })),
        now: () => new Date(start + hours * hour),
        ...options,
      });
      const { total, linked, providerStopped, ...outcomes } = summary;
      assert.ok(total >= indexes.length);
      assert.equal(linked, 0);
      assert.equal(providerStopped, status() === 429);
      assert.equal(
        Object.values(outcomes).reduce((sum, value) => sum + value, 0),
        total,
      );
      return { requested, ...summary };
    } finally {
      await lease.release();
    }
  };
  try {
    await removeFixtures(db);
    await db.artist.createMany({
      data: indexes.map((index) => ({
        id: artistId(index),
        slug: artistId(index),
        name: artistId(index),
        aliases: [],
        genres: [],
        identityState: "LINKED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        // Later slugs have older checks; the last ten artists were never checked.
        ...(index < 60 && {
          spotifyStatsArtistId: spotifyId(index),
          spotifyStatsCheckedAt: new Date(start - (index + 1) * hour),
        }),
      })),
    });
    await db.artistIdentity.createMany({
      data: indexes.map((index) => ({
        artistId: artistId(index),
        provider: "spotify",
        externalId: spotifyId(index),
      })),
    });
    await db.artistLink.createMany({
      data: indexes.map((index) => ({
        artistId: artistId(index),
        label: "Spotify",
        source: "spotify",
        url: `https://open.spotify.com/artist/${spotifyId(index)}`,
        verified: true,
      })),
    });

    // Artists removed by the provider use their share of one batch only.
    const removed = (index) => (index >= 60 && index <= 62 ? 404 : 200);
    const first = await run(0, { status: removed, maxRequests: 12 });
    assert.deepEqual(first.requested, [...range(60, 69), 59, 58]);
    assert.equal(first.updated, 9);
    assert.equal(first.unavailable, 3);
    assert.equal(first.fresh, 23);
    const second = await run(1, { status: removed, maxRequests: 12 });
    assert.deepEqual(second.requested, range(57, 46));
    assert.equal(second.updated, 12);

    // A rate limit ends the requests of that run, and only the refused artist waits longer.
    const limited = await run(2, { status: () => 429 });
    assert.deepEqual(limited.requested, [45]);
    assert.equal(limited.unavailable, 1);
    assert.equal(limited.updated, 0);
    const resumed = await run(3, { maxRequests: 2 });
    assert.deepEqual(resumed.requested, [44, 43]);

    // The bound also holds when no request succeeds.
    const batch = await run(4, { status: () => 404, maxRequests: 20 });
    assert.deepEqual(batch.requested, range(42, 23));

    // After the older checks, the artists from the first batch are requested again.
    await db.artist.updateMany({
      where: { id: { startsWith: "stats-batch-" }, spotifyStatsCheckedAt: { not: null } },
      data: { spotifyStatsCheckedAt: new Date(start + 5 * hour) },
    });
    const last = await run(6);
    assert.deepEqual(last.requested.slice(0, 3), range(60, 62));
    assert.equal(last.updated, 3);
    assert.equal(last.deferred, 0);

    const lease = await claimOperationalState(databaseOf(db), "artist-enrichment");
    assert.equal(
      failedJob(url),
      "Spotify statistics refresh failed; snapshots retained: Operational task already running\n",
    );
    await lease.release();
  } finally {
    await removeFixtures(db);
    await db.$disconnect();
  }
});
