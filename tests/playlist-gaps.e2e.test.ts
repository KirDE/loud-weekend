// test-suite: playlist-queue
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import { readPlaylistGaps } from "../lib/catalog/playlist-gaps.ts";
import { getPlaylistRefreshFailures } from "../lib/catalog/playlist-refresh-readback.ts";
import { pauseProvider } from "../lib/catalog/provider-pause.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { festival } from "./support/catalog.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { removePlaylistFixtures } from "./support/playlist-fixtures.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
// The age of a line-up must not depend on the time zone of the database session.
process.env.PGOPTIONS = "-c TimeZone=America/New_York";
const db = createPrismaClient();
const prefix = `gap-${randomUUID()}`;
let slug: string;
let item: typeof festival;
const day = 86_400_000;
const retryAt = "2099-01-01T00:00:00.000Z";
const failure = (stage: string, reason: string) =>
  `playlist_worker_failed stage=${stage} reason=${reason}`;
const pauseKeys = ["spotify", "youtube_music"].map((name) => `playlist-provider-quota:${name}:v1`);
const clear = async () => {
  await removePlaylistFixtures(db, prefix);
  await db.operationalState.deleteMany({ where: { key: { in: pauseKeys } } });
};

async function publish(ageMs: number, job: Partial<Prisma.CatalogPlaylistRefreshCreateInput> = {}) {
  const publication = await db.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: randomUUID(),
      festivalSlug: slug,
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
      createdAt: new Date(Date.now() - ageMs),
      playlistRefresh: { create: { festivalSlug: slug, ...job } },
    },
    include: { playlistRefresh: true },
  });
  return publication.playlistRefresh!.id;
}
async function setState(provider: string, jobId: string, status: string, diagnostic?: string) {
  const key = `playlist-provider:v1:${provider}:${jobId}`;
  const payload = {
    version: 1,
    provider,
    jobId,
    status,
    attempts: 1,
    retryAt: status === "FAILED" ? retryAt : null,
    diagnostic,
  };
  await db.operationalState.upsert({
    where: { key },
    create: { key, payload },
    update: { payload },
  });
}
const gaps = async (playlists = {}, festivals = [item]) =>
  (await readPlaylistGaps(db, { festivals, playlists })).map(
    ({ provider, reason, waitsForSpotify, diagnostic, retryAt: next }) => ({
      provider,
      reason,
      ...(waitsForSpotify && { waitsForSpotify }),
      ...(diagnostic && { diagnostic }),
      ...(next && { retryAt: next }),
    }),
  );

test.beforeEach(async () => {
  await clear();
  // Publications are append-only, so each test needs a festival of its own.
  slug = `${prefix}-${randomUUID()}`;
  item = { ...festival, slug };
  await db.festival.create({
    data: {
      slug,
      name: item.name,
      country: item.country,
      countryCode: item.countryCode,
      genres: [],
      officialUrl: item.officialUrl,
      editions: {
        create: {
          year: 2027,
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
        },
      },
    },
  });
});
test.after(async () => {
  await clear();
  await db.$disconnect();
});

test("a festival is listed once its first artists are older than seven days", async () => {
  await publish(7 * day - 3_600_000);
  assert.deepEqual(await gaps(), []);
  await publish(7 * day + 3_600_000);
  const listed = await readPlaylistGaps(db, { festivals: [item], playlists: {} });
  assert.deepEqual(
    listed.map(({ provider, reason }) => [provider, reason]),
    [
      ["spotify", "waiting"],
      ["youtube_music", "waiting"],
    ],
  );
  const age = Date.now() - new Date(listed[0].artistsSince!).valueOf();
  assert.ok(age > 7 * day && age < 8 * day);

  assert.deepEqual(await gaps({}, [{ ...item, headliners: [] }]), []);
  const spotifyUrl = "https://open.spotify.com/playlist/0123456789012345678901";
  const status = { spotifyUrl, artists: 1, tracks: 1, updatedAt: retryAt };
  assert.deepEqual(
    (await gaps({ [slug]: status })).map(({ provider }) => provider),
    ["youtube_music"],
  );
  const reviewed = {
    ...item,
    reviewedPlaylistLinks: { youtube_music: "https://reviewed.example/" },
  };
  assert.deepEqual(
    (await gaps({}, [reviewed])).map(({ provider }) => provider),
    ["spotify"],
  );
});

test("a missing playlist without a job, on hold or finished is not reported as waiting", async () => {
  const both = (reason: string) =>
    ["spotify", "youtube_music"].map((provider) => ({ provider, reason }));
  assert.deepEqual(await gaps(), both("noJob"));
  const desiredPlan = { edition_year: 2027 };
  const id = await publish(8 * day, { status: "FAILED", desiredPlan });
  assert.deepEqual(await gaps(), both("held"));
  await db.catalogPlaylistRefresh.update({ where: { id }, data: { status: "SUCCEEDED" } });
  assert.deepEqual(await gaps(), both("notStored"));
});

test("the newest job names the reason, and YouTube Music follows Spotify without a song list", async () => {
  const older = await publish(9 * day);
  await setState("spotify", older, "FAILED", failure("spotify_apply", "spotify_unauthorized"));
  const id = await publish(8 * day);
  const empty = failure("spotify_discovery", "spotify_discovery_empty");
  await setState("spotify", id, "FAILED", empty);
  const tooFewSongs = { reason: "tooFewSongs", diagnostic: empty, retryAt };
  assert.deepEqual(await gaps(), [
    { provider: "spotify", ...tooFewSongs },
    { provider: "youtube_music", waitsForSpotify: true, ...tooFewSongs },
  ]);
  assert.deepEqual(await getPlaylistRefreshFailures(slug, 2027, db), { spotify: "tooFewSongs" });

  await db.catalogPlaylistRefresh.update({
    where: { id },
    data: { desiredPlan: { edition_year: 2027 } },
  });
  for (const [status, stage, code, reason, visible] of [
    ["FAILED", "youtube_discovery", "youtube_discovery_empty", "tooFewSongs", "tooFewSongs"],
    ["FAILED", "youtube_apply", "youtube_provider_quota_exceeded", "providerLimit", true],
    ["FAILED", "youtube_apply", "youtube_time_bound_reached", "waiting", undefined],
    ["BLOCKED", "youtube_apply", "youtube_owner_ambiguous", "identity", true],
    ["FAILED", "youtube_apply", "playlist_rpc_failed", "failed", true],
  ] as const) {
    const diagnostic = failure(stage, code);
    await setState("youtube_music", id, status, diagnostic);
    assert.deepEqual((await gaps())[1], {
      provider: "youtube_music",
      reason,
      diagnostic,
      ...(status === "FAILED" && { retryAt }),
    });
    const { youtubeMusic } = await getPlaylistRefreshFailures(slug, 2027, db);
    assert.equal(youtubeMusic, visible);
  }
});

test("a stored pause of the provider explains a job that only waits", async () => {
  const id = await publish(8 * day);
  await setState(
    "spotify",
    id,
    "FAILED",
    failure("spotify_discovery", "spotify_discovery_checkpoint"),
  );
  assert.deepEqual(
    (await gaps()).map(({ reason }) => reason),
    ["waiting", "waiting"],
  );
  assert.deepEqual(await getPlaylistRefreshFailures(slug, 2027, db), {});
  await pauseProvider(db, "spotify", day);
  assert.deepEqual(
    (await gaps()).map(({ reason }) => reason),
    ["providerLimit", "providerLimit"],
  );
});
