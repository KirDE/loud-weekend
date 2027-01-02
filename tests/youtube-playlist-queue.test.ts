import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { PlaylistLeaseLostError, type PlaylistLease } from "../lib/catalog/playlist-queue.ts";
import {
  readYoutubeCheckpoint,
  saveYoutubeProgress,
  stageYoutubePlan,
  validateYoutubePlan,
  youtubeProviderState,
  type YoutubePlan,
  type YoutubeState,
} from "../lib/catalog/youtube-playlist-queue.ts";

const playlistId = "PLsynthetic001";
const url = `https://music.youtube.com/playlist?list=${playlistId}`;
const plan: YoutubePlan = {
  slug: "synthetic",
  editionYear: 2027,
  expectedUrl: "",
  title: "Festival",
  description: "Description",
  videoIds: ["00000000001", "00000000002"],
  artists: 1,
  sourceTracks: 2,
};
const lease: PlaylistLease = {
  id: "job",
  publicationId: "publication",
  festivalSlug: "synthetic",
  attempts: 1,
  leaseOwner: randomUUID(),
  leaseExpiresAt: new Date(),
};

function fixture() {
  let plans = new Map<string, unknown>();
  let states = new Map<string, YoutubeState>();
  let progress = new Map<string, unknown>();
  let binding = "";
  let expireOnWrite = false;
  let newer = false;
  let archives: unknown = null;
  const db = {
    async $transaction(callback: (tx: unknown) => Promise<unknown>) {
      const nextPlans = structuredClone(plans),
        nextStates = structuredClone(states),
        nextProgress = structuredClone(progress);
      let expired = false;
      const tx = {
        async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
          const sql = strings.join("?");
          if (sql.includes('SELECT "youtubePlan"'))
            return [
              {
                youtubePlan: nextPlans.get(values[0] as string) ?? null,
                youtubeState: nextStates.get(values[0] as string) ?? null,
              },
            ];
          if (sql.includes('job."youtubeState"')) {
            const row = nextStates.entries().next().value;
            return row ? [{ id: row[0], youtubeState: structuredClone(row[1]) }] : [];
          }
          if (sql.includes("job.status = 'RUNNING'")) return expired ? [] : [{ id: "job" }];
          return [{ id: "job" }];
        },
        async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
          const sql = strings.join("?");
          if (sql.includes('SET "youtubePlan"'))
            nextPlans.set(values[1] as string, JSON.parse(values[0] as string));
          if (sql.includes('SET "youtubeState"')) {
            const state = JSON.parse(values[0] as string);
            nextStates.set(values[1] as string, state);
            nextStates.set(values[2] as string, structuredClone(state));
          }
          if (sql.includes('SET "youtubeProgress"'))
            nextProgress.set(values[1] as string, JSON.parse(values[0] as string));
          if (sql.includes("UPDATE")) expired = expireOnWrite;
          return 1;
        },
        catalogPublication: {
          async findUniqueOrThrow() {
            return { editionYear: 2027, createdAt: new Date() };
          },
        },
        festivalEdition: {
          async findFirstOrThrow() {
            return { id: "edition" };
          },
        },
        festivalPlaylist: {
          async findUnique() {
            return binding ? { url: binding } : null;
          },
        },
        catalogPlaylistRefresh: {
          async findMany() {
            return newer ? [{ publication: { evidence: { providers: ["youtube_music"] } } }] : [];
          },
          async count() {
            return newer ? 1 : 0;
          },
        },
        operationalState: {
          async findUnique() {
            return archives === null ? null : { payload: archives };
          },
        },
      };
      const result = await callback(tx);
      plans = nextPlans;
      states = nextStates;
      progress = nextProgress;
      return result;
    },
  } as unknown as PrismaClient;
  return {
    db,
    archives(value: unknown) {
      archives = value;
    },
    expire(value: boolean) {
      expireOnWrite = value;
    },
    binding(value: string) {
      binding = value;
    },
    newer() {
      newer = true;
    },
    plans: () => plans,
    progress: () => progress,
  };
}

test("immutable archive registry blocks renamed bound, adopted and inherited identities", async () => {
  const state = fixture();
  await stageYoutubePlan(state.db, lease, plan);
  state.archives({ youtube_music: [playlistId] });
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "adopt", {
      playlistId,
      title: plan.title,
      description: plan.description,
    }),
    /Archived YouTube/,
  );
  state.archives(null);
  await youtubeProviderState(state.db, lease, "", "adopt", {
    playlistId,
    title: plan.title,
    description: plan.description,
  });
  state.archives({ youtube_music: [playlistId] });
  await assert.rejects(youtubeProviderState(state.db, lease, "", "read"), /Archived YouTube/);
  const bound = fixture();
  bound.binding(url);
  await stageYoutubePlan(bound.db, lease, { ...plan, expectedUrl: url });
  bound.archives({ youtube_music: [playlistId] });
  await assert.rejects(youtubeProviderState(bound.db, lease, url, "read"), /Archived YouTube/);
});

test("YouTube plans reject unsafe IDs, duplicates, bindings and counts", () => {
  for (const change of [
    { videoIds: [] },
    { videoIds: ["invalid"] },
    { videoIds: ["00000000001", "00000000001"] },
    { expectedUrl: "http://youtube.com/playlist?list=PLsynthetic001" },
    { artists: 0 },
    { sourceTracks: 1 },
    { title: "" },
  ]) {
    assert.throws(() => validateYoutubePlan({ ...plan, ...change }), /Invalid YouTube plan/);
  }
  validateYoutubePlan(plan);
});

function largePlan(count: number): YoutubePlan {
  const videoIds = Array.from({ length: count }, (_, i) => String(i).padStart(11, "0"));
  const artists = Math.ceil(count / 5);
  return {
    ...plan,
    expectedUrl: url,
    sourceTracks: count,
    artists,
    eligibleArtists: artists,
    videoIds,
    matches: videoIds.map((videoId, i) => ({
      artist: `Act ${Math.floor(i / 5)}`,
      title: `Song ${i}`,
      source: null,
      videoId,
    })),
  };
}

test("large plans and retained inserts stay on the same job across fenced retries", async () => {
  const state = fixture();
  state.binding(url);
  const large = largePlan(1472);
  await stageYoutubePlan(state.db, lease, large);
  const insert = {
    playlistId,
    position: 0,
    beforeIds: large.videoIds.slice(1),
    expectedIds: large.videoIds,
  };
  const wrongOrder = { ...insert, beforeIds: insert.beforeIds.toReversed() };
  await assert.rejects(
    youtubeProviderState(state.db, lease, url, "insert", wrongOrder),
    /retained/,
  );
  await youtubeProviderState(state.db, lease, url, "insert", insert);
  const retry = { ...lease, attempts: 2, leaseOwner: randomUUID() };
  assert.deepEqual(await stageYoutubePlan(state.db, retry, { ...plan, expectedUrl: url }), large);
  assert.deepEqual([...state.plans().keys()], [lease.id]);
  await assert.rejects(youtubeProviderState(state.db, retry, url, "insert", insert), /unresolved/);
  await assert.rejects(
    youtubeProviderState(state.db, retry, url, "confirm", wrongOrder),
    /mismatch/,
  );
  state.expire(true);
  await assert.rejects(
    youtubeProviderState(state.db, retry, url, "confirm", insert),
    PlaylistLeaseLostError,
  );
  state.expire(false);
  assert.deepEqual(
    (await youtubeProviderState(state.db, retry, url, "read")).pendingInsert,
    insert,
  );
  await youtubeProviderState(state.db, retry, url, "confirm", insert);
  const progress = { totalTracks: 1472, verifiedTracks: 1472, quotaUsed: 5000, complete: true };
  await saveYoutubeProgress(state.db, retry, url, progress);
  assert.deepEqual(state.progress().get(lease.id), progress);
  assert.deepEqual(state.plans().get(lease.id), large);
});

test("the track bound is separate from artist counts and ordered source evidence", () => {
  const full = largePlan(5000);
  validateYoutubePlan(full);
  for (const change of [
    { sourceTracks: 5001, matches: undefined },
    { videoIds: [...full.videoIds, "00000005000"], sourceTracks: 5001, matches: undefined },
    { eligibleArtists: 1001 },
    { matches: full.matches!.slice(0, -1) },
    { videoIds: full.videoIds.toReversed() },
  ])
    assert.throws(() => validateYoutubePlan({ ...full, ...change }), /Invalid YouTube plan/);
});

test("the lease guard accepts both ordered lists only for bounded insert messages", async () => {
  const { videoIds } = largePlan(5000);
  const intent = {
    playlistId: "P".repeat(100),
    expectedIds: videoIds,
    beforeIds: videoIds.slice(0, -1),
    position: videoIds.length - 1,
  };
  const rejected = { intent, rejection: { status: 403, reason: "R".repeat(80) } };
  function read(action: string, value: unknown) {
    // Include the spaces Python's default JSON encoder puts after commas and colons.
    const data = Buffer.from(JSON.stringify(value).replace(/[:,]/g, "$& "));
    return readYoutubeCheckpoint(
      action,
      Readable.from([data.subarray(0, 32000), data.subarray(32000)]),
    );
  }
  for (const action of ["insert", "confirm"]) assert.deepEqual(await read(action, intent), intent);
  assert.deepEqual(await read("insert-rejected", rejected), rejected);
  await assert.rejects(read("metadata", intent), /Invalid provider checkpoint/);
  await assert.rejects(read("insert", [intent, intent]), /Invalid provider checkpoint/);
});

test("discovery receives live archive IDs without persisting policy in creation state", async () => {
  const state = fixture();
  await stageYoutubePlan(state.db, lease, plan);
  state.archives({ youtube_music: ["PLhistorical001"] });
  const read = await youtubeProviderState(state.db, lease, "", "read");
  assert.deepEqual(read.archivedPlaylistIds, ["PLhistorical001"]);
  const metadata = { title: plan.title, description: `${plan.description}\n[${read.marker}]` };
  await youtubeProviderState(state.db, lease, "", "reserve", metadata);
  state.archives({ youtube_music: ["PLanotherarchive"] });
  const updated = await youtubeProviderState(state.db, lease, "", "read");
  assert.deepEqual(updated.archivedPlaylistIds, ["PLanotherarchive"]);
  assert.deepEqual(updated.creationMetadata, metadata);
  state.archives(null);
  assert.equal(
    (await youtubeProviderState(state.db, lease, "", "read")).archivedPlaylistIds,
    undefined,
  );
  state.archives({ youtube_music: ["bad"] });
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /Invalid playlist archive registry/,
  );
});

test("existing adoption is fenced and cannot overwrite a sent create or pending write", async () => {
  const state = fixture();
  await stageYoutubePlan(state.db, lease, plan);
  const payload = { playlistId, title: plan.title, description: plan.description };
  state.expire(true);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "adopt", payload),
    PlaylistLeaseLostError,
  );
  state.expire(false);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "adopt", { ...payload, title: "Other edition" }),
    /Invalid existing/,
  );
  const adopted = await youtubeProviderState(state.db, lease, "", "adopt", payload);
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.playlistId, playlistId);
  assert.equal(adopted.sent, true);
  await assert.rejects(youtubeProviderState(state.db, lease, "", "reserve", {}), /already sent/);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "adopt", payload),
    /Invalid existing/,
  );
});

test("only structured explicit rejection releases the matching pending intent under the lease", async () => {
  const state = fixture();
  await stageYoutubePlan(state.db, lease, plan);
  const read = await youtubeProviderState(state.db, lease, "", "read");
  const metadata = { title: plan.title, description: `${plan.description}\n[${read.marker}]` };
  await youtubeProviderState(state.db, lease, "", "reserve", metadata);
  const rejection = { status: 403, reason: "quotaExceeded" };
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "create-rejected", {
      intent: metadata,
      rejection: { status: 503, reason: "backendError" },
    }),
    /Invalid YouTube rejection/,
  );
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "create-rejected", {
      intent: { ...metadata, title: "Different" },
      rejection,
    }),
    /intent mismatch/,
  );
  const reopened = await youtubeProviderState(state.db, lease, "", "create-rejected", {
    intent: metadata,
    rejection,
  });
  assert.equal(reopened.sent, false);
  assert.equal(reopened.creationMetadata, null);
  assert.deepEqual(reopened.lastRejectedWrite, { operation: "create", ...rejection });
  await youtubeProviderState(state.db, lease, "", "reserve", metadata);
  await youtubeProviderState(state.db, lease, "", "bind", playlistId);
  const insert = {
    playlistId,
    expectedIds: plan.videoIds.slice(0, 1),
    beforeIds: plan.videoIds.slice(0, 1).slice(0, -1),
    position: plan.videoIds.slice(0, 1).length - 1,
  };
  await youtubeProviderState(state.db, lease, "", "insert", insert);
  state.expire(true);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "insert-rejected", { intent: insert, rejection }),
    PlaylistLeaseLostError,
  );
  state.expire(false);
  assert.deepEqual((await youtubeProviderState(state.db, lease, "", "read")).pendingInsert, insert);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "insert-rejected", {
      intent: { ...insert, expectedIds: plan.videoIds },
      rejection,
    }),
    /intent mismatch/,
  );
  const cleared = await youtubeProviderState(state.db, lease, "", "insert-rejected", {
    intent: {
      expectedIds: insert.expectedIds,
      playlistId,
      beforeIds: insert.expectedIds.slice(0, -1),
      position: insert.expectedIds.length - 1,
    },
    rejection,
  });
  assert.equal(cleared.pendingInsert, null);
  assert.equal(cleared.playlistId, playlistId);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "create-rejected", { intent: metadata, rejection }),
    /creation cannot be reopened/,
  );
});

test("only a video that no longer exists leaves the plan of this job, and one song must remain", async () => {
  const state = fixture();
  const [first, gone, third] = ["00000000001", "00000000002", "00000000003"];
  const three = { ...plan, expectedUrl: url, videoIds: [first, gone, third], sourceTracks: 3 };
  state.binding(url);
  await stageYoutubePlan(state.db, lease, three);
  const change = (
    action: "insert" | "confirm" | "insert-rejected",
    payload: unknown,
    job = lease,
  ) => youtubeProviderState(state.db, job, url, action, payload);
  const insert = (beforeIds: string[], video: string) => ({
    playlistId,
    beforeIds,
    expectedIds: [...beforeIds, video],
    position: beforeIds.length,
  });
  const refuse = async (intent: ReturnType<typeof insert>, reason: string, job = lease) => {
    await change("insert", intent, job);
    return change("insert-rejected", { intent, rejection: { status: 404, reason } }, job);
  };
  await change("insert", insert([], first));
  await change("confirm", insert([], first));
  const kept = await refuse(insert([first], gone), "playlistNotFound");
  assert.equal(kept.refusedVideos, undefined);
  await assert.rejects(change("insert", insert([first], third)), /Invalid retained/);
  const reduced = await refuse(insert([first], gone), "videoNotFound");
  assert.deepEqual(reduced.refusedVideos, { jobId: lease.id, videoIds: [gone] });
  assert.equal(reduced.pendingInsert, null);
  await assert.rejects(change("insert", insert([first], gone)), /Invalid retained/);
  await change("insert", insert([first], third));
  await change("confirm", insert([first], third));
  const progress = { verifiedTracks: 2, totalTracks: 2, quotaUsed: 200, complete: true };
  await saveYoutubeProgress(state.db, lease, url, progress);
  await assert.rejects(
    saveYoutubeProgress(state.db, lease, url, { ...progress, totalTracks: 3, complete: false }),
    /progress plan mismatch/,
  );
  assert.deepEqual(state.plans().get(lease.id), three);

  // The plan of a newer job comes from a new search.
  const next = { ...lease, id: "newer-job", publicationId: "newer-publication" };
  await stageYoutubePlan(state.db, next, { ...three, videoIds: [gone], sourceTracks: 1 });
  const last = await refuse(insert([], gone), "videoNotFound", next);
  assert.equal(last.refusedVideos, undefined);
});

test("durable YouTube discovery is immutable, edition-bound and rolls back on lease expiry", async () => {
  const state = fixture();
  state.expire(true);
  await assert.rejects(stageYoutubePlan(state.db, lease, plan), PlaylistLeaseLostError);
  assert.equal(state.plans().size, 0);
  state.expire(false);
  assert.deepEqual(await stageYoutubePlan(state.db, lease, plan), plan);
  assert.deepEqual(
    await stageYoutubePlan(state.db, lease, { ...plan, videoIds: ["00000000003"] }),
    plan,
  );
  state.binding(url);
  await assert.rejects(stageYoutubePlan(state.db, lease, plan), /binding changed/);
});

test("creation metadata and insert ambiguities survive newer jobs; no reservation may overwrite them", async () => {
  const state = fixture();
  await stageYoutubePlan(state.db, lease, plan);
  const read = await youtubeProviderState(state.db, lease, "", "read");
  const metadata = { title: plan.title, description: `${plan.description}\n[${read.marker}]` };
  const intent = await youtubeProviderState(state.db, lease, "", "reserve", metadata);
  await youtubeProviderState(state.db, lease, "", "bind", playlistId);
  const insert = {
    playlistId,
    expectedIds: plan.videoIds.slice(0, 1),
    beforeIds: plan.videoIds.slice(0, 1).slice(0, -1),
    position: plan.videoIds.slice(0, 1).length - 1,
  };
  await youtubeProviderState(state.db, lease, "", "insert", insert);
  const next = { ...lease, id: "newer-job", publicationId: "newer-publication" };
  await stageYoutubePlan(state.db, next, {
    ...plan,
    title: "Newer festival",
    videoIds: ["00000000003"],
  });
  const inherited = await youtubeProviderState(state.db, next, "", "read");
  assert.equal(inherited.marker, intent.marker);
  assert.deepEqual(inherited.creationMetadata, metadata);
  assert.deepEqual(inherited.pendingInsert, insert);
  await assert.rejects(
    youtubeProviderState(state.db, next, "", "reserve", metadata),
    /already sent/,
  );
  await assert.rejects(
    youtubeProviderState(state.db, next, "", "insert", {
      playlistId,
      expectedIds: ["00000000003"],
      beforeIds: ["00000000003"].slice(0, -1),
      position: ["00000000003"].length - 1,
    }),
    /unresolved/,
  );
  await youtubeProviderState(state.db, next, "", "confirm", {
    expectedIds: insert.expectedIds,
    playlistId,
    beforeIds: insert.expectedIds.slice(0, -1),
    position: insert.expectedIds.length - 1,
  });
  assert.equal((await youtubeProviderState(state.db, next, "", "read")).pendingInsert, null);
  await youtubeProviderState(state.db, next, "", "insert", {
    playlistId,
    expectedIds: ["00000000003"],
    beforeIds: ["00000000003"].slice(0, -1),
    position: ["00000000003"].length - 1,
  });
});

test("existing binding is authoritative; metadata confirmations ignore JSON key order", async () => {
  const state = fixture();
  state.binding(url);
  await stageYoutubePlan(state.db, lease, { ...plan, expectedUrl: url });
  await assert.rejects(
    youtubeProviderState(state.db, lease, url, "reserve", {}),
    /already sent or bound/,
  );
  const metadata = { playlistId, title: plan.title, description: plan.description };
  await youtubeProviderState(state.db, lease, url, "metadata", metadata);
  await assert.rejects(
    youtubeProviderState(state.db, lease, url, "insert", {
      playlistId,
      expectedIds: plan.videoIds,
      beforeIds: plan.videoIds.slice(0, -1),
      position: plan.videoIds.length - 1,
    }),
    /unresolved/,
  );
  await youtubeProviderState(state.db, lease, url, "metadata-confirm", {
    description: metadata.description,
    title: metadata.title,
    playlistId,
  });
  state.binding(`https://music.youtube.com/playlist?list=PLanother0001`);
  await assert.rejects(youtubeProviderState(state.db, lease, url, "read"), /binding changed/);
});

test("partial progress is durable; invalid completion and newer publications fail closed", async () => {
  const state = fixture();
  await stageYoutubePlan(state.db, lease, plan);
  const partial = { verifiedTracks: 1, totalTracks: 2, quotaUsed: 5000, complete: false };
  await saveYoutubeProgress(state.db, lease, "", partial);
  assert.deepEqual(state.progress().get(lease.id), partial);
  await assert.rejects(
    saveYoutubeProgress(state.db, lease, "", { ...partial, complete: true }),
    /Invalid YouTube progress/,
  );
  await assert.rejects(
    saveYoutubeProgress(state.db, lease, "", { ...partial, quotaUsed: 5001 }),
    /Invalid YouTube progress/,
  );
  state.newer();
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube plan superseded/,
  );
});

test("frozen create plan resumes its proven published identity, preserving pending writes and plan", async () => {
  const state = fixture();
  await stageYoutubePlan(state.db, lease, plan);
  await youtubeProviderState(state.db, lease, "", "adopt", {
    playlistId,
    title: plan.title,
    description: plan.description,
  });
  state.binding(url);
  const pending = { playlistId, beforeIds: [], expectedIds: [plan.videoIds[0]], position: 0 };
  await youtubeProviderState(state.db, lease, "", "insert", pending);
  assert.deepEqual(
    (await youtubeProviderState(state.db, lease, "", "read")).pendingInsert,
    pending,
  );
  assert.deepEqual(state.plans().get("job"), plan);
  state.archives({ youtube_music: [playlistId] });
  await assert.rejects(youtubeProviderState(state.db, lease, "", "read"), /Archived YouTube/);
  state.archives(null);
  state.newer();
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube plan superseded/,
  );
  state.binding("https://music.youtube.com/playlist?list=PLdifferent001");
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube binding changed/,
  );
});

test("binding without acknowledged same-edition creation identity never authorizes replay", async () => {
  const state = fixture();
  await stageYoutubePlan(state.db, lease, plan);
  state.binding(url);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube binding changed/,
  );
  state.binding("");
  await youtubeProviderState(state.db, lease, "", "reserve", {
    title: plan.title,
    description: `${plan.description}\n[festival-radar:youtube:job]`,
  });
  state.binding(url);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube binding changed/,
  );
});
