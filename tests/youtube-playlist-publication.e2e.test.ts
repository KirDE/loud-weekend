import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runProviderWorker } from "../lib/catalog/playlist-provider-worker.ts";
import {
  publishYoutubeCheckpoint,
  type YoutubePlaylistResult,
} from "../lib/catalog/youtube-playlist-checkpoint.ts";
import { PlaylistLeaseLostError, type PlaylistLease } from "../lib/catalog/playlist-queue.ts";
import {
  stageYoutubePlan,
  youtubeProviderState,
  saveYoutubeProgress,
  type YoutubePlan,
  type YoutubeState,
} from "../lib/catalog/youtube-playlist-queue.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { removePlaylistFixtures } from "./support/playlist-fixtures.ts";

const url = process.env.PLAYLIST_TEST_DATABASE_URL;
requireLocalDisposableDatabase(url, "PLAYLIST_TEST_DATABASE_URL");

const db = createPrismaClient({ url });
test.after(() => db.$disconnect());

const slugPrefix = "youtube-test-";
const youtubeUrl = "https://music.youtube.com/playlist?list=PLsynthetic001";
/** Songs with a gap of every kind. The simulated provider answers the insert of 00000000009 with 404 videoNotFound. */
const gaps: Partial<YoutubePlan> = {
  videoIds: ["00000000001", "00000000009", "00000000002"],
  artists: 2,
  sourceTracks: 4,
  eligibleArtists: 3,
  unmatchedReasons: { duplicateTrack: 1 },
  matches: [
    { artist: "First", title: "One", source: null, videoId: "00000000001" },
    { artist: "Second", title: "Gone", source: null, videoId: "00000000009" },
    { artist: "First", title: "Two", source: null, videoId: "00000000002" },
    { artist: "Third", title: "Two", source: null, videoId: null },
  ],
};

async function youtubeFestival(t: TestContext, change: Partial<YoutubePlan> = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-db-publication-test-"));
  const slug = slugPrefix + randomUUID();
  t.after(async () => {
    await removePlaylistFixtures(db, slugPrefix);
    await rm(directory, { recursive: true, force: true });
  });
  const { editions } = await db.festival.create({
    data: {
      slug,
      name: "Synthetic festival",
      country: "Test",
      countryCode: "DE",
      genres: [],
      officialUrl: "https://example.test/",
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-06-01"),
          endDate: new Date("2027-06-02"),
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date("2026-01-01"),
          playlists: {
            create: {
              provider: "spotify",
              url:
                "https://open.spotify.com/playlist/" + randomUUID().replace(/-/g, "").slice(0, 22),
            },
          },
        },
      },
    },
    include: { editions: true },
  });
  const plan: YoutubePlan = {
    slug,
    editionYear: 2027,
    expectedUrl: "",
    title: "Synthetic festival 2027",
    description: "Synthetic description",
    videoIds: ["00000000001"],
    artists: 1,
    sourceTracks: 1,
    ...change,
  };
  const remotePath = path.join(directory, "remote.json");
  const publish = async (lease: PlaylistLease) => {
    const planPath = path.join(directory, "plan.json");
    await writeFile(planPath, JSON.stringify(plan));
    const { stdout } = await promisify(execFile)(
      process.env.PLAYLIST_PYTHON ?? "python3",
      ["tests/fixtures/youtube-db-provider.py", planPath, remotePath],
      {
        env: {
          ...process.env,
          DATABASE_URL: url,
          PLAYLIST_PROVIDER: "youtube_music",
          PLAYLIST_LEASE: JSON.stringify(lease),
          YOUTUBE_EXPECTED_URL: "",
          PLAYLIST_GUARD_NODE: process.execPath,
          PLAYLIST_GUARD_SCRIPT: "scripts/playlist-lease-guard.ts",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      },
    );
    await publishYoutubeCheckpoint(
      databaseOf(db),
      lease,
      JSON.parse(stdout) as YoutubePlaylistResult,
    );
  };
  let jobs = 0;
  /** A newer publication of the same edition with its own job, which runs at once. */
  const runJob = async (work: (lease: PlaylistLease) => Promise<void>) => {
    // Keep a failed job of this festival out of the scan of the worker.
    await db.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "retryAt" = (clock_timestamp() AT
TIME ZONE 'UTC') + interval '1 day' WHERE "festivalSlug" = ${slug} AND status = 'FAILED'`;
    const number = jobs++;
    // The marker contains this ID, and its digits must not count as an edition year.
    const id = `cmy1924${randomUUID().replaceAll("-", "")}`;
    await db.catalogPublication.create({
      data: {
        source: "INGESTION",
        sourceId: `youtube:${randomUUID()}`,
        festivalSlug: slug,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers: ["youtube_music"] },
        createdAt: new Date(Date.UTC(2027, 0, 1, 0, 0, number)),
        playlistRefresh: {
          create: {
            id,
            festivalSlug: slug,
            requestedAt: new Date(Date.UTC(1999, 0, 1, 0, 0, number)),
          },
        },
      },
    });
    const { status } = await runProviderWorker(databaseOf(db), "youtube_music", async (lease) => {
      assert.equal(lease.id, id);
      await work(lease);
    });
    return {
      id,
      status,
      job: () => db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } }),
    };
  };
  const binding = () =>
    db.festivalPlaylist.findFirst({
      where: { editionId: editions[0].id, provider: "youtube_music" },
    });
  const remote = async () => {
    const { calls, items } = JSON.parse(
      await readFile(path.join(directory, "remote.json"), "utf8"),
    );
    const posts = (path: string) =>
      calls.filter((call: string[]) => call[0] === "POST" && call[1] === path).length;
    return {
      created: posts("playlists"),
      inserted: posts("playlistItems"),
      videos: items.map((item: { video: string }) => item.video),
    };
  };
  /** An earlier run, in which the provider carried out every request up to `last`. Its answer never arrived. */
  const earlierRun = async (lease: PlaylistLease, last: "create" | "insert" | "confirm") => {
    const change = (action: "reserve" | "bind" | "insert" | "confirm", payload: unknown) =>
      youtubeProviderState(databaseOf(db), lease, "", action, payload);
    const { marker } = await youtubeProviderState(databaseOf(db), lease, "", "read");
    const snippet = { title: plan.title, description: `${plan.description}\n[${marker}]` };
    await change("reserve", snippet);
    const items = [];
    if (last !== "create") {
      await change("bind", "PLsynthetic001");
      const expectedIds = plan.videoIds;
      const insert = { playlistId: "PLsynthetic001", expectedIds, beforeIds: [], position: 0 };
      await change("insert", insert);
      if (last === "confirm") await change("confirm", insert);
      items.push({ id: "item-0", video: expectedIds[0] });
    }
    const metadata = {
      id: "PLsynthetic001",
      snippet: { ...snippet, channelId: "owner" },
      status: { privacyStatus: "public" },
    };
    const remote = { metadata, items, serial: items.length, calls: [] };
    await writeFile(remotePath, JSON.stringify(remote));
  };
  return { editionId: editions[0].id, plan, earlierRun, publish, runJob, binding, remote };
}

for (const unknown of ["create", "insert"] as const)
  test(`the next job finishes a playlist after an unknown ${unknown} without duplicates`, async (t) => {
    const { plan, earlierRun, publish, runJob, binding, remote } = await youtubeFestival(t);
    const lost = await runJob(async (lease) => {
      await stageYoutubePlan(databaseOf(db), lease, plan);
      await earlierRun(lease, unknown);
      throw new Error("The answer was lost");
    });
    assert.equal(lost.status, "FAILED");
    const before = await lost.job();
    assert.equal(before.status, "PENDING");
    const { sent, playlistId, pendingInsert, marker } = before.youtubeState as YoutubeState;
    assert.equal(sent, true);
    assert.equal(playlistId, unknown === "create" ? null : "PLsynthetic001");
    assert.equal(Boolean(pendingInsert), unknown === "insert");
    assert.equal(await binding(), null);

    const next = await runJob(async (lease) => {
      await stageYoutubePlan(databaseOf(db), lease, plan);
      await publish(lease);
    });
    assert.equal(next.status, "SUCCEEDED");
    assert.equal(((await next.job()).youtubeState as YoutubeState).marker, marker);
    // Nothing that the provider already carried out is sent again.
    const inserted = unknown === "create" ? 1 : 0;
    assert.deepEqual(await remote(), { created: 0, inserted, videos: ["00000000001"] });
    assert.equal((await binding())?.url, youtubeUrl);
  });

test("a publication leaves out a video that is gone and records its coverage", async (t) => {
  const { editionId, plan, publish, runJob, binding, remote } = await youtubeFestival(t, gaps);
  const { status } = await runJob(async (lease) => {
    await stageYoutubePlan(databaseOf(db), lease, plan);
    await publish(lease);
  });
  assert.equal(status, "SUCCEEDED");
  const videos = ["00000000001", "00000000002"];
  assert.deepEqual(await remote(), { created: 1, inserted: 3, videos });
  const published = (await binding())!;
  assert.equal(published.url, youtubeUrl);
  assert.ok(published.syncedAt);
  assert.equal(published.trackCount, 2);
  assert.equal(published.artistCount, 1);
  assert.deepEqual(published.coverageEvidence, {
    matchedArtists: 1,
    eligibleArtists: 3,
    unmatchedReasons: { duplicateTrack: 1, noEligibleTrack: 1 },
    recordedAt: published.syncedAt.toISOString(),
  });
  const spotify = { editionId, provider: "spotify" };
  const other = await db.festivalPlaylist.findFirstOrThrow({ where: spotify });
  assert.equal(other.syncedAt, null);
});

test("a repeated run after the publication keeps the staged plan and the playlist", async (t) => {
  const { plan, earlierRun, publish, runJob, remote } = await youtubeFestival(t);
  const { status, job } = await runJob(async (lease) => {
    await stageYoutubePlan(databaseOf(db), lease, plan);
    const other = { ...plan, videoIds: ["00000000003"], matches: undefined };
    assert.deepEqual(await stageYoutubePlan(databaseOf(db), lease, other), plan);
    await earlierRun(lease, "confirm");
    const result = { url: youtubeUrl, expectedUrl: "", artists: 1, tracks: 1 };
    const progress = { verifiedTracks: 1, totalTracks: 1, quotaUsed: 1, complete: true };
    await saveYoutubeProgress(databaseOf(db), lease, "", progress);
    await publishYoutubeCheckpoint(databaseOf(db), lease, result);
    // The plan names no playlist. The repeated run must use the one that the first run created.
    const { playlistId } = await youtubeProviderState(databaseOf(db), lease, "", "read");
    assert.equal(playlistId, "PLsynthetic001");
    await publish(lease);
  });
  assert.equal(status, "SUCCEEDED");
  assert.deepEqual((await job()).youtubePlan, plan);
  assert.deepEqual(await remote(), { created: 0, inserted: 0, videos: plan.videoIds });
});

test("a job without its lease cannot change the provider state", async (t) => {
  const { editionId, plan, runJob } = await youtubeFestival(t);
  await db.festivalPlaylist.create({
    data: { editionId, provider: "youtube_music", url: youtubeUrl },
  });
  await assert.rejects(
    runJob(async (lease) => {
      await stageYoutubePlan(databaseOf(db), lease, { ...plan, expectedUrl: youtubeUrl });
      await db.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "leaseExpiresAt" = (clock_timestamp()
AT TIME ZONE 'UTC') - interval '1 second' WHERE id = ${lease.id}`;
      await assert.rejects(
        youtubeProviderState(databaseOf(db), lease, youtubeUrl, "insert", {
          playlistId: "PLsynthetic001",
          expectedIds: ["00000000001"],
          beforeIds: [],
          position: 0,
        }),
        PlaylistLeaseLostError,
      );
      await assert.rejects(
        saveYoutubeProgress(databaseOf(db), lease, youtubeUrl, {
          verifiedTracks: 2,
          totalTracks: 2,
          quotaUsed: 1,
          complete: true,
        }),
        PlaylistLeaseLostError,
      );
    }),
    /Provider lease lost/,
  );
});
