import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { Prisma } from "@prisma/client";
import sharp from "sharp";
import { saveFestivalLogo } from "../lib/catalog/logo-assets.ts";
import { assertSpotifyPlanCurrent } from "../lib/catalog/playlist-queue.ts";
import type { PlaylistProvider } from "../lib/catalog/playlist-provider-worker.ts";
import { requestPlaylistRefresh } from "../lib/catalog/playlist-refresh-request.ts";
import { TRACK_POLICY_MIGRATION_KEY, trackPolicyKey } from "../lib/catalog/spotify-repertoire.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { removePlaylistFixtures } from "./support/playlist-fixtures.ts";
import { runPlaylistJob } from "./support/playlist-job.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.YOUTUBE_MUSIC_CREDENTIALS_FILE = process.env.YOUTUBE_MUSIC_OAUTH_FILE = "must-not-read";
const db = createPrismaClient();
test.after(() => db.$disconnect());

const readBack = "tests/fixtures/fileless-provider.py";
const slugPrefix = "fileless-";
const spotifyUrl = "https://open.spotify.com/playlist/" + "a".repeat(22);
const youtubeUrl = "https://music.youtube.com/playlist?list=PLsynthetic001";
const act = "Первая группа";

/** A festival with both playlists. Its jobs are older than any other job, so they run first. */
async function playlistFestival(t: TestContext, acts = [act]) {
  const slug = slugPrefix + randomUUID();
  t.after(async () => {
    await db.operationalState.deleteMany({
      where: { OR: [{ key: { startsWith: "playlist-covers:v1:" } }, { key: { contains: slug } }] },
    });
    await removePlaylistFixtures(db, slugPrefix);
    await db.artist.deleteMany({ where: { slug: { startsWith: slugPrefix } } });
  });
  const rules = { schemaVersion: 1, ready: true };
  await db.operationalState.upsert({
    where: { key: TRACK_POLICY_MIGRATION_KEY },
    create: { key: TRACK_POLICY_MIGRATION_KEY, payload: rules },
    update: {},
  });
  const { editions } = await db.festival.create({
    data: {
      slug,
      name: "Synthetic",
      country: "Test",
      countryCode: "DE",
      genres: [],
      officialUrl: "https://example.test/",
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-06-01"),
          endDate: new Date("2027-06-02"),
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
          playlists: {
            create: [
              { provider: "spotify", url: spotifyUrl },
              { provider: "youtube_music", url: youtubeUrl },
            ],
          },
          lineup: {
            create: acts.map((name, position) => ({
              billing: "LINEUP" as const,
              position,
              artist: {
                create: {
                  slug: `${slug}-${position}`,
                  name,
                  aliases: [],
                  genres: [],
                  identityState: "UNRESOLVED" as const,
                  topTracks: [],
                  recentSetlists: [],
                  freshness: {},
                },
              },
            })),
          },
        },
      },
    },
    include: { editions: true },
  });
  const desiredPlan = {
    slug,
    edition_year: 2027,
    playlist_url: spotifyUrl,
    playlist_id: "a".repeat(22),
    playlist_name: "Synthetic",
    festival: "Synthetic",
    track_uris: ["spotify:track:" + "b".repeat(22)],
    track_count: 1,
    artists_count: 1,
    report: [{ artist: acts[0] }],
  };
  const youtubePlan = {
    slug,
    editionYear: 2027,
    expectedUrl: youtubeUrl,
    title: "Synthetic 2027",
    description: "Synthetic description",
    videoIds: ["00000000001"],
    artists: 1,
    sourceTracks: 1,
  };
  const addJob = async (
    providers: PlaylistProvider[],
    job: Omit<Prisma.CatalogPlaylistRefreshUncheckedCreateInput, "publicationId" | "festivalSlug">,
  ) => {
    const { playlistRefresh } = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: randomUUID(),
        festivalSlug: slug,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers },
        playlistRefresh: {
          create: { festivalSlug: slug, requestedAt: new Date("1900-01-01"), ...job },
        },
      },
      include: { playlistRefresh: true },
    });
    return playlistRefresh!;
  };
  return { slug, editionId: editions[0].id, desiredPlan, youtubePlan, addJob };
}

const readJob = (id: string) => db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });

const endDelay = (provider: PlaylistProvider, jobId: string) =>
  db.$executeRaw`UPDATE "OperationalState" SET payload = payload || '{"retryAt": null}'
    WHERE key = ${`playlist-provider:v1:${provider}:${jobId}`}`;

/** Starts the script of the service. `program` takes the place of the Python interpreter. */
async function runScript(t: TestContext, program: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "playlist-script-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const python = path.join(directory, "python");
  await writeFile(python, program, { mode: 0o700 });
  const { code, stdout } = await promisify(execFile)(
    process.execPath,
    ["--experimental-strip-types", "scripts/playlist-provider-worker.ts", "spotify"],
    {
      env: {
        ...process.env,
        APP_ROOT: directory,
        PLAYLIST_PYTHON: python,
        PLAYLIST_WORK_DIRECTORY: directory,
      },
    },
  ).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error: { code: number; stdout: string }) => error,
  );
  const files = (await readdir(directory)).filter((name) => name !== "python");
  return { code, result: JSON.parse(stdout), files };
}

test("the worker script reads a staged plan back without any plan files", async (t) => {
  const { desiredPlan, addJob } = await playlistFestival(t);
  const { id: jobId } = await addJob(["spotify"], { desiredPlan });
  assert.deepEqual(await runScript(t, await readFile(readBack, "utf8")), {
    code: 0,
    result: { provider: "spotify", jobId, status: "SUCCEEDED" },
    files: ["shared"],
  });
});

test("the worker script fails with its job", async (t) => {
  const { desiredPlan, addJob } = await playlistFestival(t);
  const { id: jobId } = await addJob(["spotify"], { desiredPlan });
  const refuse = '#!/usr/bin/env python3\nimport sys\nsys.exit("playlist_rpc_failed")\n';
  const diagnostic = "playlist_worker_failed stage=spotify_apply reason=playlist_rpc_failed";
  assert.deepEqual(await runScript(t, refuse), {
    code: 1,
    result: { provider: "spotify", jobId, status: "FAILED", diagnostic },
    files: ["shared"],
  });
});

for (const provider of ["spotify", "youtube_music"] as const)
  test(`a staged ${provider} plan is read back and stays unchanged`, async (t) => {
    const { slug, editionId, desiredPlan, youtubePlan, addJob } = await playlistFestival(t);
    const { id } = await addJob(["spotify", "youtube_music"], { desiredPlan, youtubePlan });
    assert.equal((await runPlaylistJob(db, provider, readBack)).status, "SUCCEEDED");
    const job = await readJob(id);
    // The other provider still has to confirm its plan.
    assert.equal(job.status, "PENDING");
    assert.equal(job.leaseOwner, null);
    assert.deepEqual(job.desiredPlan, desiredPlan);
    assert.deepEqual(job.youtubePlan, youtubePlan);
    if (provider === "youtube_music")
      assert.equal((job.youtubeProgress as { complete: boolean }).complete, true);
    const bindings = await db.festivalPlaylist.findMany({ where: { editionId } });
    assert.deepEqual(bindings.map(({ url }) => url).sort(), [youtubeUrl, spotifyUrl]);
    for (const binding of bindings) {
      assert.equal(Boolean(binding.syncedAt), binding.provider === provider);
      assert.equal(binding.trackCount, binding.provider === provider ? 1 : null);
    }
    await assertSpotifyPlanCurrent(databaseOf(db), {
      festivalSlug: slug,
      publicationId: job.publicationId,
    });
  });

for (const [name, status] of [
  [act, "SUCCEEDED"],
  ["Вторая группа", "FAILED"],
])
  test(`a YouTube job with the song report of ${act} and the line-up ${name} is ${status}`, async (t) => {
    const { desiredPlan, youtubePlan, addJob } = await playlistFestival(t, [name]);
    await addJob(["spotify"], {
      desiredPlan: { ...desiredPlan, report: [{ artist: act }] },
      status: "SUCCEEDED",
    });
    const { id } = await addJob(["youtube_music"], { youtubePlan });
    assert.equal((await runPlaylistJob(db, "youtube_music", readBack)).status, status);
    // The song report stays with its own job.
    assert.equal((await readJob(id)).desiredPlan, null);
  });

for (const provider of ["spotify", "youtube_music"] as const) {
  test(`a run without a job sends one cover to ${provider}`, async (t) => {
    const { slug, editionId } = await playlistFestival(t);
    await db.festivalPlaylist.updateMany({ where: { editionId }, data: { syncedAt: new Date() } });
    const logo = sharp({ create: { width: 60, height: 60, channels: 3, background: "#336699" } });
    await saveFestivalLogo(databaseOf(db), slug, await logo.png().toBuffer(), "image/png");
    const idle = { status: "IDLE", provider };
    const cover = { festivalSlug: slug, status: "APPLIED" };
    assert.deepEqual(await runPlaylistJob(db, provider, readBack), { ...idle, cover });
    assert.deepEqual(await runPlaylistJob(db, provider, readBack), idle);
  });

  // Saved search progress does not fail the service. Only the next run, which continues it, fails here.
  test(`an unfinished ${provider} search continues in the next run`, async (t) => {
    const { desiredPlan, addJob } = await playlistFestival(t);
    if (provider === "youtube_music")
      await addJob(["spotify"], { desiredPlan, status: "SUCCEEDED" });
    const { id: jobId } = await addJob([provider], {});
    const stage = provider === "spotify" ? "spotify_discovery" : "youtube_discovery";
    const diagnostic = `playlist_worker_failed stage=${stage} reason=`;
    const search = () => runPlaylistJob(db, provider, "tests/fixtures/unfinished-search.py");
    assert.deepEqual(await search(), {
      provider,
      jobId,
      status: "UNFINISHED",
      diagnostic: `${diagnostic}${stage}_checkpoint`,
    });
    await endDelay(provider, jobId);
    assert.deepEqual(await search(), {
      provider,
      jobId,
      status: "FAILED",
      diagnostic: diagnostic + "playlist_rpc_failed",
    });
  });
}

for (const [line, missing, outcome] of [
  [
    "accepts a song report without the acts that the planner leaves out",
    [],
    { status: "SUCCEEDED" },
  ],
  [
    "refuses a song report from before an act joined the line-up",
    ["Later Act"],
    {
      status: "FAILED",
      diagnostic: "playlist_worker_failed stage=setup reason=youtube_song_report_incomplete",
    },
  ],
] as const)
  test(`a YouTube-only request ${line}`, async (t) => {
    const acts = ["Example Artist", "DJ Example", "Excluded Act", ...missing].map(
      // The artist names of all festivals are unique.
      (name) => `${name} ${randomUUID()}`,
    );
    const { slug, desiredPlan, youtubePlan, addJob } = await playlistFestival(t, acts);
    await db.operationalState.create({
      data: {
        key: trackPolicyKey(`${slug}-2`),
        payload: {
          schemaVersion: 1,
          excluded: true,
          reviewedOriginal: false,
          blockedPrimaryNames: [],
          blockedVersionHints: [],
        },
      },
    });
    await addJob(["spotify"], { desiredPlan, status: "SUCCEEDED" });
    const actor = await db.user.create({ data: { email: `${slug}@example.test`, role: "ADMIN" } });
    const edition = { festivalSlug: slug, editionYear: 2027 };
    const { status, jobId } = await requestPlaylistRefresh(databaseOf(db), { ...edition, actor });
    assert.equal(status, "queued");
    await db.catalogPlaylistRefresh.update({
      where: { id: jobId },
      data: { requestedAt: new Date("1900-01-01"), youtubePlan },
    });
    assert.deepEqual(await runPlaylistJob(db, "youtube_music", readBack), {
      provider: "youtube_music",
      jobId,
      ...outcome,
    });
  });
