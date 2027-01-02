import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { leasePlaylistJob } from "./support/playlist-fixtures.ts";
import { PlaylistLeaseLostError } from "../lib/catalog/playlist-queue.ts";
import { stageYoutubePlan, youtubeProviderState } from "../lib/catalog/youtube-playlist-queue.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
test.after(async () => {
  await db.$disconnect();
});

test("real PostgreSQL existing adoption, exact rejected-write recovery and expired-lease fencing", async () => {
  const slug = "youtube-recovery-" + randomUUID();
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
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
        },
      },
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
  const job = await db.catalogPlaylistRefresh.create({
    data: {
      publicationId: publication.id,
      festivalSlug: slug,
      requestedAt: new Date("1800-01-01"),
    },
  });
  try {
    const claim = await leasePlaylistJob(db, job.id);
    const plan = {
      slug,
      editionYear: 2027,
      expectedUrl: "",
      title: "Synthetic 2027",
      description: "Synthetic",
      videoIds: ["00000000001"],
      artists: 1,
      sourceTracks: 1,
    };
    await stageYoutubePlan(databaseOf(db), claim, plan);
    const state = await youtubeProviderState(databaseOf(db), claim, "", "read");
    const metadata = { title: plan.title, description: `${plan.description}\n[${state.marker}]` };
    await youtubeProviderState(databaseOf(db), claim, "", "reserve", metadata);
    const rejection = { status: 403, reason: "quotaExceeded" };
    await assert.rejects(
      youtubeProviderState(databaseOf(db), claim, "", "adopt", {
        playlistId: "PLsynthetic001",
        title: plan.title,
        description: plan.description,
      }),
      /Invalid existing/,
    );
    const rejected = await youtubeProviderState(databaseOf(db), claim, "", "create-rejected", {
      intent: metadata,
      rejection,
    });
    assert.equal(rejected.sent, false);
    const adopted = await youtubeProviderState(databaseOf(db), claim, "", "adopt", {
      playlistId: "PLsynthetic001",
      title: plan.title,
      description: plan.description,
    });
    assert.equal(adopted.adopted, true);
    assert.equal(adopted.playlistId, "PLsynthetic001");
    assert.deepEqual(
      (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: job.id } })).youtubeState,
      adopted,
    );
    const insert = {
      playlistId: adopted.playlistId,
      expectedIds: plan.videoIds,
      beforeIds: plan.videoIds.slice(0, -1),
      position: plan.videoIds.length - 1,
    };
    await youtubeProviderState(databaseOf(db), claim, "", "insert", insert);
    await assert.rejects(
      youtubeProviderState(databaseOf(db), claim, "", "insert-rejected", {
        intent: insert,
        rejection: { status: 503, reason: "backendError" },
      }),
      /Invalid YouTube rejection/,
    );
    assert.deepEqual(
      (await youtubeProviderState(databaseOf(db), claim, "", "read")).pendingInsert,
      insert,
    );
    // A previously adopted/renamed identity remains protected by immutable ID.
    const archiveKey = "playlist-provider-archives-v1";
    await db.operationalState.create({
      data: { key: archiveKey, payload: { youtube_music: [adopted.playlistId] } },
    });
    try {
      await assert.rejects(
        youtubeProviderState(databaseOf(db), claim, "", "read"),
        /Archived YouTube/,
      );
      await assert.rejects(
        youtubeProviderState(databaseOf(db), claim, "", "insert-rejected", {
          intent: insert,
          rejection,
        }),
        /Archived YouTube/,
      );
      assert.deepEqual(
        (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: job.id } })).youtubeState,
        { ...adopted, pendingInsert: insert },
      );
    } finally {
      await db.operationalState.delete({ where: { key: archiveKey } });
    }
    const retry = await leasePlaylistJob(db, job.id);
    await db.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "leaseExpiresAt" = (clock_timestamp()
AT TIME ZONE 'UTC') - interval '1 second' WHERE id = ${job.id}`;
    await assert.rejects(
      youtubeProviderState(databaseOf(db), retry, "", "insert-rejected", {
        intent: insert,
        rejection,
      }),
      PlaylistLeaseLostError,
    );
    const retained = (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: job.id } }))
      .youtubeState as { pendingInsert: unknown };
    assert.deepEqual(retained.pendingInsert, insert);
  } finally {
    await db.catalogPlaylistRefresh.update({
      where: { id: job.id },
      data: { status: "SUCCEEDED", leaseOwner: null, leaseExpiresAt: null },
    });
    await db.festival.delete({ where: { id: festival.id } });
  }
});
