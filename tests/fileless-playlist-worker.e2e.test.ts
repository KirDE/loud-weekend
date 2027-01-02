import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { saveFestivalLogo } from "../lib/catalog/logo-assets.ts";
import { requestPlaylistRefresh } from "../lib/catalog/playlist-refresh-request.ts";
import { TRACK_POLICY_MIGRATION_KEY, trackPolicyKey } from "../lib/catalog/spotify-repertoire.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { removePlaylistFixtures } from "./support/playlist-fixtures.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
test.after(async () => {
  await db.$disconnect();
});

test("actual worker pipes durable plans to Python and commits fenced read-back without any plan files", async () => {
  const slugPrefix = "fileless-";
  const slug = slugPrefix + randomUUID();
  const directory = await mkdtemp("/tmp/fileless-worker-test-");
  const removeFixtures = async () => {
    await db.operationalState.deleteMany({ where: { key: { startsWith: "playlist-covers:v1:" } } });
    await removePlaylistFixtures(db, slugPrefix);
    await db.artist.deleteMany({ where: { slug: { startsWith: slugPrefix } } });
  };
  try {
    await removeFixtures();
    const artist = await db.artist.create({
      data: {
        slug,
        name: "Первая группа",
        aliases: [],
        genres: [],
        identityState: "UNRESOLVED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
      },
    });
    const spotifyUrl = "https://open.spotify.com/playlist/" + "a".repeat(22);
    const youtubeUrl = "https://music.youtube.com/playlist?list=PLsynthetic001";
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
          },
        },
      },
      include: { editions: true },
    });
    await db.lineupEntry.create({
      data: {
        editionId: festival.editions[0].id,
        artistId: artist.id,
        billing: "HEADLINER",
        position: 0,
      },
    });
    const publication = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: slug,
        festivalSlug: slug,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
      },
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
      report: [{ artist: "Первая группа" }],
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
    const job = await db.catalogPlaylistRefresh.create({
      data: {
        publicationId: publication.id,
        festivalSlug: slug,
        requestedAt: new Date("1900-01-01"),
        desiredPlan,
        youtubePlan,
      },
    });
    const launcher = path.join(directory, "python");
    await writeFile(launcher, await readFile("tests/fixtures/fileless-provider.py"), {
      mode: 0o700,
    });
    const runWorker = async (provider: string) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--experimental-strip-types", "scripts/playlist-provider-worker.ts", provider],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            APP_ROOT: directory,
            NODE_ENV: "test",
            PLAYLIST_LOCK_HELD: "true",
            PLAYLIST_PYTHON: launcher,
            PLAYLIST_WORK_DIRECTORY: directory,
            YOUTUBE_MUSIC_CREDENTIALS_FILE: "must-not-read",
            YOUTUBE_MUSIC_OAUTH_FILE: "must-not-read",
          },
          timeout: 120_000,
          maxBuffer: 64_000,
        },
      );
      return JSON.parse(stdout);
    };
    for (const provider of ["spotify", "youtube_music"])
      assert.equal((await runWorker(provider)).status, "SUCCEEDED");
    const after = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: job.id } });
    assert.equal(after.status, "SUCCEEDED");
    assert.equal(after.leaseOwner, null);
    assert.deepEqual(after.desiredPlan, desiredPlan);
    assert.deepEqual(after.youtubePlan, youtubePlan);
    assert.equal((after.youtubeProgress as { complete: boolean }).complete, true);
    const bindings = await db.festivalPlaylist.findMany({
      where: { editionId: festival.editions[0].id },
    });
    assert.equal(bindings.length, 2);
    assert.ok(bindings.every((item) => item.syncedAt && item.trackCount === 1));
    assert.equal(bindings.find((item) => item.provider === "spotify")!.url, spotifyUrl);
    assert.equal(bindings.find((item) => item.provider === "youtube_music")!.url, youtubeUrl);
    const youtubePublication = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: slug + "-youtube-only",
        festivalSlug: slug,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers: ["youtube_music"] },
      },
    });
    const youtubeJob = await db.catalogPlaylistRefresh.create({
      data: { publicationId: youtubePublication.id, festivalSlug: slug, youtubePlan },
    });
    // The song report lacks this act. Only the letters of its own script show that.
    await db.artist.update({ where: { id: artist.id }, data: { name: "Вторая группа" } });
    await assert.rejects(runWorker("youtube_music"), (error: { stdout?: string }) => {
      const { status, jobId } = JSON.parse(error.stdout!);
      assert.deepEqual({ status, jobId }, { status: "FAILED", jobId: youtubeJob.id });
      return true;
    });
    await db.artist.update({ where: { id: artist.id }, data: { name: artist.name } });
    await db.$executeRaw`UPDATE "OperationalState" SET payload = payload || '{"retryAt": null}'
      WHERE key = ${"playlist-provider:v1:youtube_music:" + youtubeJob.id}`;
    assert.equal((await runWorker("youtube_music")).status, "SUCCEEDED");
    assert.equal(
      (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: youtubeJob.id } }))
        .desiredPlan,
      null,
    );
    const { assertSpotifyPlanCurrent } = await import("../lib/catalog/playlist-queue.ts");
    await assertSpotifyPlanCurrent(db, { festivalSlug: slug, publicationId: publication.id });
    const logo = sharp({ create: { width: 60, height: 60, channels: 3, background: "#336699" } });
    await saveFestivalLogo(db, slug, await logo.png().toBuffer(), "image/png");
    for (const provider of ["spotify", "youtube_music"]) {
      const idle = { status: "IDLE", provider };
      const cover = { festivalSlug: slug, status: "APPLIED" };
      assert.deepEqual(await runWorker(provider), { ...idle, cover });
      assert.deepEqual(await runWorker(provider), idle);
    }
    // Saved search progress does not fail the service. Only the next run, which continues it, fails here.
    const policies = {
      key: "spotify-track-policy-migration:v1",
      payload: { schemaVersion: 1, ready: true },
    };
    await db.operationalState.upsert({
      where: { key: policies.key },
      create: policies,
      update: {},
    });
    await writeFile(
      launcher,
      `#!/usr/bin/env python3
import json, sys
if "discoveryCheckpoint" in json.load(sys.stdin):
    sys.exit("playlist_rpc_failed")
print(json.dumps({"discoveryCheckpoint": {"report": []}}))
`,
    );
    for (const [provider, name] of [
      ["youtube_music", "youtube"],
      ["spotify", "spotify"],
    ]) {
      const search = await db.catalogPublication.create({
        data: {
          source: "ADMIN",
          sourceId: `${slug}-${name}-search`,
          festivalSlug: slug,
          editionYear: 2027,
          actorLabel: "test",
          fields: ["lineup"],
          lineupChanged: true,
          evidence: { providers: [provider] },
          playlistRefresh: { create: { festivalSlug: slug } },
        },
        include: { playlistRefresh: true },
      });
      const searchRun = {
        provider,
        jobId: search.playlistRefresh!.id,
        diagnostic: `playlist_worker_failed stage=${name}_discovery reason=`,
      };
      assert.deepEqual(await runWorker(provider), {
        ...searchRun,
        status: "UNFINISHED",
        diagnostic: `${searchRun.diagnostic}${name}_discovery_checkpoint`,
      });
      await db.$executeRaw`UPDATE "OperationalState" SET payload = payload || '{"retryAt": null}'
        WHERE key = ${`playlist-provider:v1:${provider}:${searchRun.jobId}`}`;
      await assert.rejects(runWorker(provider), (error: { code?: number; stdout?: string }) => {
        assert.equal(error.code, 1);
        assert.deepEqual(JSON.parse(error.stdout!), {
          ...searchRun,
          status: "FAILED",
          diagnostic: searchRun.diagnostic + "playlist_rpc_failed",
        });
        return true;
      });
    }
    assert.deepEqual((await readdir(directory)).sort(), ["python", "shared"]);
  } finally {
    await removeFixtures();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a YouTube-only request accepts a song report without the acts that the planner leaves out", async () => {
  const slugPrefix = "youtube-only-";
  const slug = slugPrefix + randomUUID();
  const [played, dj, excluded, later] = [
    "Example Artist",
    "DJ Example",
    "Excluded Act",
    "Later Act",
  ];
  const slugOf = (name: string) => `${slug}-${name.toLowerCase().replaceAll(" ", "-")}`;
  const url = "https://music.youtube.com/playlist?list=PLsynthetic001";
  const edition = { festivalSlug: slug, editionYear: 2027 };
  const directory = await mkdtemp("/tmp/youtube-only-test-");
  const launcher = path.join(directory, "python");
  const removeFixtures = async () => {
    await removePlaylistFixtures(db, slugPrefix);
    await db.operationalState.deleteMany({
      where: { key: { startsWith: trackPolicyKey(slugPrefix) } },
    });
    await db.artist.deleteMany({ where: { slug: { startsWith: slugPrefix } } });
  };
  try {
    await removeFixtures();
    await writeFile(launcher, await readFile("tests/fixtures/fileless-provider.py"), {
      mode: 0o700,
    });
    const rules = { schemaVersion: 1, ready: true };
    await db.operationalState.upsert({
      where: { key: TRACK_POLICY_MIGRATION_KEY },
      create: { key: TRACK_POLICY_MIGRATION_KEY, payload: rules },
      update: {},
    });
    await db.operationalState.create({
      data: {
        key: trackPolicyKey(slugOf(excluded)),
        payload: {
          schemaVersion: 1,
          excluded: true,
          reviewedOriginal: false,
          blockedPrimaryNames: [],
          blockedVersionHints: [],
        },
      },
    });
    const act = (name: string, position: number) => ({
      billing: "LINEUP" as const,
      position,
      artist: {
        create: {
          slug: slugOf(name),
          name: `${name} ${slug}`,
          aliases: [],
          genres: [],
          identityState: "UNRESOLVED" as const,
          topTracks: [],
          recentSetlists: [],
          freshness: {},
        },
      },
    });
    await db.festival.create({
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
            status: "PARTIAL",
            ticketStatus: "UNKNOWN",
            recordState: "CURRENT",
            completeness: "PARTIAL",
            sourceUpdatedAt: new Date(),
            playlists: { create: { provider: "youtube_music", url } },
            lineup: { create: [played, dj, excluded, later].map(act) },
          },
        },
      },
    });
    await db.catalogPublication.create({
      data: {
        ...edition,
        source: "ADMIN",
        sourceId: slug,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers: ["spotify"] },
        playlistRefresh: {
          create: {
            festivalSlug: slug,
            status: "SUCCEEDED",
            desiredPlan: { edition_year: 2027, report: [{ artist: `${played} ${slug}` }] },
          },
        },
      },
    });
    const actor = await db.user.create({ data: { email: `${slug}@example.test`, role: "ADMIN" } });
    const { status, jobId } = await requestPlaylistRefresh(db, { ...edition, actor });
    assert.equal(status, "queued");
    await db.catalogPlaylistRefresh.update({
      where: { id: jobId },
      data: {
        requestedAt: new Date("1900-01-01"),
        youtubePlan: {
          slug,
          editionYear: 2027,
          expectedUrl: url,
          title: "Synthetic 2027",
          description: "Synthetic description",
          videoIds: ["00000000001"],
          artists: 1,
          sourceTracks: 1,
        },
      },
    });
    const runWorker = () =>
      promisify(execFile)(
        process.execPath,
        ["--experimental-strip-types", "scripts/playlist-provider-worker.ts", "youtube_music"],
        {
          env: {
            ...process.env,
            APP_ROOT: directory,
            PLAYLIST_PYTHON: launcher,
            YOUTUBE_MUSIC_CREDENTIALS_FILE: "must-not-read",
            YOUTUBE_MUSIC_OAUTH_FILE: "must-not-read",
          },
          timeout: 120_000,
        },
      ).catch((error: { stdout: string }) => error);
    const run = { provider: "youtube_music", jobId };
    // The song report was finished before this act joined the line-up.
    assert.deepEqual(JSON.parse((await runWorker()).stdout), {
      ...run,
      status: "FAILED",
      diagnostic: "playlist_worker_failed stage=setup reason=youtube_song_report_incomplete",
    });
    await db.lineupEntry.deleteMany({ where: { artist: { slug: slugOf(later) } } });
    await db.$executeRaw`UPDATE "OperationalState" SET payload = payload || '{"retryAt": null}'
      WHERE key = ${"playlist-provider:v1:youtube_music:" + jobId}`;
    assert.deepEqual(JSON.parse((await runWorker()).stdout), { ...run, status: "SUCCEEDED" });
  } finally {
    await removeFixtures();
    await rm(directory, { recursive: true, force: true });
  }
});
