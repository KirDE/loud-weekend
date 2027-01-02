import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import {
  backfillSpotifyRepertoires,
  countArtistRepertoires,
  readArtistRepertoire,
} from "../lib/catalog/artist-repertoire.ts";
import type { PlaylistLease } from "../lib/catalog/playlist-queue.ts";
import { publishSpotifyCheckpoint } from "../lib/catalog/spotify-playlist-checkpoint.ts";
import { repertoireBindingKey, trackPolicyKey } from "../lib/catalog/spotify-repertoire.ts";
import { publishYoutubeCheckpoint } from "../lib/catalog/youtube-playlist-checkpoint.ts";
import { validateYoutubePlan, type YoutubePlan } from "../lib/catalog/youtube-playlist-queue.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { removePlaylistFixtures } from "./support/playlist-fixtures.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const prefix = "repertoire-test-";
const year = 2027;
const id = (letter: string) => letter.repeat(22);
const ruleKeys: string[] = [];

async function festivalWith(artists: string[]) {
  const slug = prefix + randomUUID();
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Synthetic",
      country: "Test",
      countryCode: "DE",
      genres: [],
      officialUrl: "https://example.test/",
      editions: {
        create: {
          year,
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
          lineup: {
            create: artists.map((name, position) => ({
              billing: "LINEUP",
              position,
              artist: {
                connectOrCreate: {
                  where: { slug: prefix + name },
                  create: {
                    slug: prefix + name,
                    name,
                    aliases: [],
                    genres: [],
                    identityState: "UNRESOLVED",
                    topTracks: [],
                    recentSetlists: [],
                    freshness: {},
                  },
                },
              },
            })),
          },
        },
      },
    },
    include: { editions: true },
  });
  return { slug, editionId: festival.editions[0].id };
}

async function leasedJob(slug: string, plans: Prisma.CatalogPlaylistRefreshUpdateInput) {
  const publication = await db.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: randomUUID(),
      festivalSlug: slug,
      editionYear: year,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
    },
  });
  const job = await db.catalogPlaylistRefresh.create({
    data: {
      ...(plans as object),
      publicationId: publication.id,
      festivalSlug: slug,
      status: "RUNNING",
      attempts: 1,
      startedAt: new Date(),
      leaseOwner: randomUUID(),
      leaseExpiresAt: new Date(Date.now() + 120_000),
    },
  });
  return job as typeof job & PlaylistLease;
}

const finishJob = (id: string) =>
  db.catalogPlaylistRefresh.update({
    where: { id },
    data: { status: "SUCCEEDED", leaseOwner: null, leaseExpiresAt: null },
  });

type Entry = {
  artist: string;
  songs?: [string, string, string][];
  errors?: string[];
  skip?: string;
};
function spotifyPlan(url: string, entries: Entry[]) {
  const uris = entries.flatMap(({ songs = [] }) =>
    songs.map(([, track]) => `spotify:track:${track}`),
  );
  return {
    edition_year: year,
    playlist_url: url,
    track_uris: uris,
    track_count: uris.length,
    artists_count: entries.length,
    report: entries.map(({ artist, songs = [], errors = [], skip }) => ({
      artist,
      count: songs.length,
      tracks: songs.map(([title]) => `${artist} - ${title}`),
      errors,
      choice_log: [
        ...(skip ? [{ source: "setlist.fm", trigger: "Song", skip }] : []),
        ...songs.map(([title, , source]) =>
          source.startsWith("repertoire") ? { source, matched: title } : { source, name: title },
        ),
      ],
    })),
  };
}

async function publishSpotify(entries: Entry[]) {
  const { slug, editionId } = await festivalWith(entries.map(({ artist }) => artist));
  const url = `https://open.spotify.com/playlist/${randomUUID().replaceAll("-", "").slice(0, 22)}`;
  await db.festivalPlaylist.create({ data: { editionId, provider: "spotify", url } });
  const plan = spotifyPlan(url, entries);
  const job = await leasedJob(slug, { desiredPlan: plan });
  const publish = () =>
    publishSpotifyCheckpoint(databaseOf(db), job, {
      url,
      artists: plan.artists_count,
      tracks: plan.track_count,
    });
  return { slug, editionId, job, publish };
}
const songs = async (name: string) => {
  const { spotify, youtube_music } = await readArtistRepertoire(prefix + name, databaseOf(db));
  const list = (value: typeof spotify) =>
    value?.songs.map(({ title, trackId, reason }) => [title, trackId, reason]);
  return { spotify: list(spotify), youtube: list(youtube_music) };
};

/** Every stored Spotify list gets an old YouTube Music list next to it. */
async function addYoutubeLists() {
  await db.artistRepertoire.createMany({
    data: (
      await db.artistRepertoire.findMany({ where: { artist: { slug: { startsWith: prefix } } } })
    ).map(({ artistId, checkedAt }) => ({
      artistId,
      checkedAt,
      provider: "youtube_music",
      songs: [{ title: "Old", trackId: "abc-DEF_123", reason: "recent_setlist" }],
    })),
  });
}

async function clean() {
  await removePlaylistFixtures(db, prefix);
  await db.artist.deleteMany({ where: { slug: { startsWith: prefix } } });
  await db.operationalState.deleteMany({ where: { key: { in: ruleKeys } } });
}
async function addRule(key: string, payload: Prisma.InputJsonObject) {
  ruleKeys.push(key);
  await db.operationalState.create({ data: { key, payload } });
}
const policy = (excluded: boolean) => ({
  schemaVersion: 1,
  excluded,
  reviewedOriginal: false,
  blockedPrimaryNames: [],
  blockedVersionHints: [],
});
test.beforeEach(clean);
test.after(async () => {
  await clean();
  await db.$disconnect();
});

test("a read-back Spotify playlist publishes the songs of its artists in playlist order", async () => {
  const { publish } = await publishSpotify([
    {
      artist: "first",
      skip: "bad_version",
      songs: [
        ["Zeta - Live", id("a"), "setlist.fm"],
        ["Alpha", id("b"), "spotify-fallback"],
      ],
    },
    { artist: "reviewed", songs: [["Duet", id("c"), "repertoire-fallback"]] },
    { artist: "unknown source", songs: [["Song", id("d"), "somewhere"]] },
  ]);
  assert.deepEqual(await songs("first"), { spotify: undefined, youtube: undefined });
  await publish();
  assert.deepEqual(await songs("first"), {
    spotify: [
      ["Zeta - Live", id("a"), "recent_setlist"],
      ["Alpha", id("b"), "top_track"],
    ],
    youtube: undefined,
  });
  assert.deepEqual((await songs("reviewed")).spotify, [["Duet", id("c"), "reviewed_release"]]);
  assert.equal((await songs("unknown source")).spotify, undefined);
});

test("an act without songs loses its list only after a complete search", async () => {
  const other: Entry = { artist: "other", songs: [["Song", id("e"), "setlist.fm"]] };
  const names = ["failed", "duplicate", "none"];
  await (
    await publishSpotify(
      names.map((artist, index) => ({ artist, songs: [["Old", id(`${index}`), "setlist.fm"]] })),
    )
  ).publish();
  await addYoutubeLists();
  const { publish } = await publishSpotify([
    other,
    { artist: "failed", errors: ["setlist lookup failed"] },
    { artist: "duplicate", skip: "duplicate_song_key" },
    { artist: "none", skip: "no_spotify_match" },
  ]);
  await publish();
  for (const name of ["failed", "duplicate"]) {
    const { spotify, youtube } = await songs(name);
    assert.deepEqual([spotify?.length, youtube?.length], [1, 1], name);
  }
  assert.deepEqual(await songs("none"), { spotify: [], youtube: [] });
});

test("evidence for one festival edition never reaches the artist page", async () => {
  const { slug, publish } = await publishSpotify([
    { artist: "scoped", songs: [["Song", id("f"), "repertoire-setlist"]] },
    { artist: "global", songs: [["Song", id("g"), "repertoire-setlist"]] },
  ]);
  const scope = { festivalSlug: slug, editionYear: year };
  await addRule(repertoireBindingKey(prefix + "scoped", scope), { profileKey: "test" });
  await publish();
  assert.equal((await songs("scoped")).spotify, undefined);
  assert.equal((await songs("global")).spotify?.length, 1);
});

test("a refresh removes the songs from before a reviewed correction", async () => {
  const wrong = (artist: string, letter: string): Entry => ({
    artist,
    songs: [["Wrong band", id(letter), "spotify-fallback"]],
  });
  const names = ["profile", "scoped profile", "scoped policy", "excluded", "corrected"];
  const { slug, editionId, job, publish } = await publishSpotify([
    ...names.map((name, index) => wrong(name, `${index}`)),
    wrong("no rule", "k"),
  ]);
  await publish();
  await addYoutubeLists();
  await finishJob(job.id);
  const scope = { festivalSlug: slug, editionYear: year };
  await addRule(repertoireBindingKey(prefix + "profile"), { profileKey: "test" });
  await addRule(repertoireBindingKey(prefix + "scoped profile", scope), { profileKey: "test" });
  await addRule(trackPolicyKey(prefix + "scoped policy", scope), policy(false));
  await addRule(trackPolicyKey(prefix + "excluded"), policy(true));
  await addRule(trackPolicyKey(prefix + "corrected"), policy(false));

  // The planner leaves an excluded act out of the report. The act stays in the lineup.
  const { url } = await db.festivalPlaylist.findFirstOrThrow({ where: { editionId } });
  const plan = spotifyPlan(url, [
    { artist: "profile", errors: ["lookup failed"] },
    { artist: "scoped profile", songs: [["Right", id("m"), "repertoire-setlist"]] },
    { artist: "scoped policy", songs: [["Right", id("n"), "setlist.fm"]] },
    { artist: "corrected", songs: [["Right", id("o"), "setlist.fm"]] },
    { artist: "no rule", errors: ["lookup failed"] },
  ]);
  const refresh = await leasedJob(slug, { desiredPlan: plan });
  await publishSpotifyCheckpoint(databaseOf(db), refresh, { url, artists: 5, tracks: 3 });
  for (const name of ["profile", "scoped profile", "scoped policy", "excluded"])
    assert.deepEqual(await songs(name), { spotify: undefined, youtube: undefined }, name);
  assert.deepEqual(await songs("corrected"), {
    spotify: [["Right", id("o"), "recent_setlist"]],
    youtube: undefined,
  });
  const { spotify, youtube } = await songs("no rule");
  assert.deepEqual([spotify, youtube?.length], [[["Wrong band", id("k"), "top_track"]], 1]);
});

test("YouTube Music keeps its own list and shows a missing match as missing", async () => {
  const { slug, editionId } = await festivalWith(["first"]);
  const url = "https://music.youtube.com/playlist?list=PL" + randomUUID();
  await db.festivalPlaylist.create({ data: { editionId, provider: "youtube_music", url } });
  const plan: YoutubePlan = {
    slug,
    editionYear: year,
    expectedUrl: url,
    title: "Synthetic 2027",
    description: "",
    videoIds: ["abc-DEF_123"],
    artists: 1,
    sourceTracks: 2,
    eligibleArtists: 1,
    matches: [
      { artist: "first", title: "Zeta", source: "setlist.fm", videoId: null },
      { artist: "first", title: "Alpha", source: "spotify-fallback", videoId: "abc-DEF_123" },
    ],
  };
  const matches = plan.matches!.map((match) => ({ ...match, videoId: null }));
  assert.throws(() => validateYoutubePlan({ ...plan, matches }), /Invalid YouTube plan/);
  const progress = { verifiedTracks: 1, totalTracks: 1, quotaUsed: 1, complete: true };
  const job = await leasedJob(slug, { youtubePlan: plan, youtubeProgress: progress });
  await publishYoutubeCheckpoint(databaseOf(db), job, { url, artists: 1, tracks: 1 });
  assert.deepEqual(await songs("first"), {
    spotify: undefined,
    youtube: [
      ["Zeta", null, "recent_setlist"],
      ["Alpha", "abc-DEF_123", "top_track"],
    ],
  });
});

test("the backfill adds finished playlists once and never replaces a newer list", async () => {
  const count = async () =>
    (await countArtistRepertoires(databaseOf(db))).find(({ provider }) => provider === "spotify")
      ?.artists ?? 0;
  const before = await count();
  const { job, editionId } = await publishSpotify([
    { artist: "finished", songs: [["Song", id("h"), "setlist.fm"]] },
    { artist: "newer", songs: [["Old", id("i"), "setlist.fm"]] },
    { artist: "excluded", songs: [["Homonym", id("l"), "spotify-fallback"]] },
    { artist: "corrected", songs: [["Homonym", id("m"), "spotify-fallback"]] },
  ]);
  await addRule(trackPolicyKey(prefix + "excluded"), policy(true));
  await addRule(repertoireBindingKey(prefix + "corrected"), { profileKey: "test" });
  const syncedAt = new Date("2026-11-01T10:00:00.000Z");
  await db.festivalPlaylist.updateMany({ where: { editionId }, data: { syncedAt, trackCount: 4 } });
  await backfillSpotifyRepertoires(databaseOf(db));
  assert.equal((await songs("finished")).spotify, undefined, "the playlist is not finished yet");

  await finishJob(job.id);
  const artist = await db.artist.findUniqueOrThrow({ where: { slug: prefix + "newer" } });
  await db.artistRepertoire.create({
    data: {
      artistId: artist.id,
      provider: "spotify",
      checkedAt: new Date(syncedAt.getTime() + 1),
      songs: [{ title: "New", trackId: id("j"), reason: "top_track" }],
    },
  });
  for (let run = 0; run < 2; run++) {
    await backfillSpotifyRepertoires(databaseOf(db));
    assert.deepEqual((await songs("finished")).spotify, [["Song", id("h"), "recent_setlist"]]);
    assert.deepEqual((await songs("newer")).spotify, [["New", id("j"), "top_track"]]);
    for (const name of ["excluded", "corrected"])
      assert.equal((await songs(name)).spotify, undefined, name);
    assert.equal(await count(), before + 2);
  }
  const { spotify } = await readArtistRepertoire(prefix + "finished", databaseOf(db));
  assert.equal(spotify?.checkedAt, syncedAt.toISOString());
});
