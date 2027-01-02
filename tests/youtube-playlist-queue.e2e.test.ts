import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PlaylistLeaseLostError } from "../lib/catalog/playlist-queue.ts";
import {
  saveYoutubeProgress,
  stageYoutubePlan,
  youtubeProviderState,
} from "../lib/catalog/youtube-playlist-queue.ts";
import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import {
  leasePlaylistJob,
  removePlaylistFixtures,
  whileWritesEndLeases,
} from "./support/playlist-fixtures.ts";
import { largeYoutubePlan, playlistId, url, youtubePlan } from "./support/youtube-plans.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slugPrefix = "youtube-queue-";
const archives = { key: "playlist-provider-archives-v1" };
async function reset() {
  await removePlaylistFixtures(db, slugPrefix);
  await db.operationalState.deleteMany({ where: archives });
}
test.beforeEach(reset);
test.after(async () => {
  await reset();
  await db.$disconnect();
});
const expiring = <T>(step: () => Promise<T>) => whileWritesEndLeases(db, step);

/** A festival whose first playlist job is running. */
async function fixture() {
  const slug = slugPrefix + randomUUID();
  const { editions } = await db.festival.create({
    data: {
      slug,
      name: "Synthetic",
      country: "Test",
      countryCode: "DE",
      officialUrl: "https://example.test/",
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
    include: { editions: true },
  });
  const addJob = async (stored: { youtubePlan?: object } = {}) => {
    const publication = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: slugPrefix + randomUUID(),
        festivalSlug: slug,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers: ["youtube_music"] },
      },
    });
    return db.catalogPlaylistRefresh.create({
      data: { publicationId: publication.id, festivalSlug: slug, ...stored },
    });
  };
  const lease = await leasePlaylistJob(db, (await addJob()).id);
  const binding = { editionId: editions[0].id, provider: "youtube_music" };
  return {
    db: databaseOf(db),
    plan: youtubePlan(slug),
    lease,
    job: () => db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: lease.id } }),
    async archives(payload: object | null) {
      await db.operationalState.deleteMany({ where: archives });
      if (payload) await db.operationalState.create({ data: { ...archives, payload } });
    },
    async binding(address: string) {
      await db.festivalPlaylist.deleteMany({ where: binding });
      if (address) await db.festivalPlaylist.create({ data: { ...binding, url: address } });
    },
    /** A newer job has found its videos. */
    newer: () => addJob({ youtubePlan: {} }),
    /** Ends the first job and starts the one of a newer publication. */
    async nextJob() {
      const data = { status: "FAILED" as const, leaseOwner: null, leaseExpiresAt: null };
      await db.catalogPlaylistRefresh.update({ where: { id: lease.id }, data });
      return leasePlaylistJob(db, (await addJob()).id);
    },
  };
}

test("immutable archive registry blocks renamed bound, adopted and inherited identities", async () => {
  const state = await fixture();
  const { lease, plan } = state;
  await stageYoutubePlan(state.db, lease, plan);
  await state.archives({ youtube_music: [playlistId] });
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "adopt", {
      playlistId,
      title: plan.title,
      description: plan.description,
    }),
    /Archived YouTube/,
  );
  await state.archives(null);
  await youtubeProviderState(state.db, lease, "", "adopt", {
    playlistId,
    title: plan.title,
    description: plan.description,
  });
  await state.archives({ youtube_music: [playlistId] });
  await assert.rejects(youtubeProviderState(state.db, lease, "", "read"), /Archived YouTube/);
  const bound = await fixture();
  await bound.binding(url);
  await stageYoutubePlan(bound.db, bound.lease, { ...bound.plan, expectedUrl: url });
  await bound.archives({ youtube_music: [playlistId] });
  await assert.rejects(
    youtubeProviderState(bound.db, bound.lease, url, "read"),
    /Archived YouTube/,
  );
});

test("large plans and retained inserts stay on the same job across fenced retries", async () => {
  const state = await fixture();
  const { lease, plan } = state;
  await state.binding(url);
  const large = largeYoutubePlan(plan, 1472);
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
  const retry = await leasePlaylistJob(db, lease.id);
  assert.deepEqual(await stageYoutubePlan(state.db, retry, { ...plan, expectedUrl: url }), large);
  await assert.rejects(youtubeProviderState(state.db, retry, url, "insert", insert), /unresolved/);
  await assert.rejects(
    youtubeProviderState(state.db, retry, url, "confirm", wrongOrder),
    /mismatch/,
  );
  await assert.rejects(
    expiring(() => youtubeProviderState(state.db, retry, url, "confirm", insert)),
    PlaylistLeaseLostError,
  );
  assert.deepEqual(
    (await youtubeProviderState(state.db, retry, url, "read")).pendingInsert,
    insert,
  );
  await youtubeProviderState(state.db, retry, url, "confirm", insert);
  const progress = { totalTracks: 1472, verifiedTracks: 1472, quotaUsed: 5000, complete: true };
  await saveYoutubeProgress(state.db, retry, url, progress);
  assert.deepEqual((await state.job()).youtubeProgress, progress);
  assert.deepEqual((await state.job()).youtubePlan, large);
});

test("discovery receives live archive IDs without persisting policy in creation state", async () => {
  const state = await fixture();
  const { lease, plan } = state;
  await stageYoutubePlan(state.db, lease, plan);
  await state.archives({ youtube_music: ["PLhistorical001"] });
  const read = await youtubeProviderState(state.db, lease, "", "read");
  assert.deepEqual(read.archivedPlaylistIds, ["PLhistorical001"]);
  const metadata = { title: plan.title, description: `${plan.description}\n[${read.marker}]` };
  await youtubeProviderState(state.db, lease, "", "reserve", metadata);
  await state.archives({ youtube_music: ["PLanotherarchive"] });
  const updated = await youtubeProviderState(state.db, lease, "", "read");
  assert.deepEqual(updated.archivedPlaylistIds, ["PLanotherarchive"]);
  assert.deepEqual(updated.creationMetadata, metadata);
  await state.archives(null);
  assert.equal(
    (await youtubeProviderState(state.db, lease, "", "read")).archivedPlaylistIds,
    undefined,
  );
  await state.archives({ youtube_music: ["bad"] });
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /Invalid playlist archive registry/,
  );
});

test("existing adoption is fenced and cannot overwrite a sent create or pending write", async () => {
  const state = await fixture();
  const { lease, plan } = state;
  await stageYoutubePlan(state.db, lease, plan);
  const payload = { playlistId, title: plan.title, description: plan.description };
  await assert.rejects(
    expiring(() => youtubeProviderState(state.db, lease, "", "adopt", payload)),
    PlaylistLeaseLostError,
  );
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
  const state = await fixture();
  const { lease, plan } = state;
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
  await assert.rejects(
    expiring(() =>
      youtubeProviderState(state.db, lease, "", "insert-rejected", { intent: insert, rejection }),
    ),
    PlaylistLeaseLostError,
  );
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
  const state = await fixture();
  const { lease, plan } = state;
  const [first, gone, third] = ["00000000001", "00000000002", "00000000003"];
  const three = { ...plan, expectedUrl: url, videoIds: [first, gone, third], sourceTracks: 3 };
  await state.binding(url);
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
  assert.deepEqual((await state.job()).youtubePlan, three);

  // The plan of a newer job comes from a new search.
  const next = await state.nextJob();
  await stageYoutubePlan(state.db, next, { ...three, videoIds: [gone], sourceTracks: 1 });
  const last = await refuse(insert([], gone), "videoNotFound", next);
  assert.equal(last.refusedVideos, undefined);
});

test("durable YouTube discovery is immutable, edition-bound and rolls back on lease expiry", async () => {
  const state = await fixture();
  const { lease, plan } = state;
  await assert.rejects(
    expiring(() => stageYoutubePlan(state.db, lease, plan)),
    PlaylistLeaseLostError,
  );
  assert.equal((await state.job()).youtubePlan, null);
  assert.deepEqual(await stageYoutubePlan(state.db, lease, plan), plan);
  assert.deepEqual(
    await stageYoutubePlan(state.db, lease, { ...plan, videoIds: ["00000000003"] }),
    plan,
  );
  await state.binding(url);
  await assert.rejects(stageYoutubePlan(state.db, lease, plan), /binding changed/);
});

test("creation metadata and insert ambiguities survive newer jobs; no reservation may overwrite them", async () => {
  const state = await fixture();
  const { lease, plan } = state;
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
  const next = await state.nextJob();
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
  const state = await fixture();
  const { lease, plan } = state;
  await state.binding(url);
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
  await state.binding(`https://music.youtube.com/playlist?list=PLanother0001`);
  await assert.rejects(youtubeProviderState(state.db, lease, url, "read"), /binding changed/);
});

test("partial progress is durable; invalid completion and newer publications fail closed", async () => {
  const state = await fixture();
  const { lease, plan } = state;
  await stageYoutubePlan(state.db, lease, plan);
  const partial = { verifiedTracks: 1, totalTracks: 2, quotaUsed: 5000, complete: false };
  await saveYoutubeProgress(state.db, lease, "", partial);
  assert.deepEqual((await state.job()).youtubeProgress, partial);
  await assert.rejects(
    saveYoutubeProgress(state.db, lease, "", { ...partial, complete: true }),
    /Invalid YouTube progress/,
  );
  await assert.rejects(
    saveYoutubeProgress(state.db, lease, "", { ...partial, quotaUsed: 5001 }),
    /Invalid YouTube progress/,
  );
  await state.newer();
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube plan superseded/,
  );
});

test("frozen create plan resumes its proven published identity, preserving pending writes and plan", async () => {
  const state = await fixture();
  const { lease, plan } = state;
  await stageYoutubePlan(state.db, lease, plan);
  await youtubeProviderState(state.db, lease, "", "adopt", {
    playlistId,
    title: plan.title,
    description: plan.description,
  });
  await state.binding(url);
  const pending = { playlistId, beforeIds: [], expectedIds: [plan.videoIds[0]], position: 0 };
  await youtubeProviderState(state.db, lease, "", "insert", pending);
  assert.deepEqual(
    (await youtubeProviderState(state.db, lease, "", "read")).pendingInsert,
    pending,
  );
  assert.deepEqual((await state.job()).youtubePlan, plan);
  await state.archives({ youtube_music: [playlistId] });
  await assert.rejects(youtubeProviderState(state.db, lease, "", "read"), /Archived YouTube/);
  await state.archives(null);
  await state.newer();
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube plan superseded/,
  );
  await state.binding("https://music.youtube.com/playlist?list=PLdifferent001");
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube binding changed/,
  );
});

test("binding without acknowledged same-edition creation identity never authorizes replay", async () => {
  const state = await fixture();
  const { lease, plan } = state;
  await stageYoutubePlan(state.db, lease, plan);
  await state.binding(url);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube binding changed/,
  );
  await state.binding("");
  await youtubeProviderState(state.db, lease, "", "reserve", {
    title: plan.title,
    description: `${plan.description}\n[festival-radar:youtube:${lease.id}]`,
  });
  await state.binding(url);
  await assert.rejects(
    youtubeProviderState(state.db, lease, "", "read"),
    /YouTube binding changed/,
  );
});
