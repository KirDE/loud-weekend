import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  spotifyCreationState,
  stagePlaylistPlan,
  type PlaylistLease,
  type SpotifyCreation,
  PlaylistLeaseLostError,
} from "../lib/catalog/playlist-queue.ts";
import { runProviderWorker } from "../lib/catalog/playlist-provider-worker.ts";
import { publishSpotifyCheckpoint } from "../lib/catalog/spotify-playlist-checkpoint.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { removePlaylistFixtures } from "./support/playlist-fixtures.ts";

// Explicit opt-in only; never fall through to an application's DATABASE_URL.
const url = process.env.PLAYLIST_TEST_DATABASE_URL;
requireLocalDisposableDatabase(url, "PLAYLIST_TEST_DATABASE_URL");

test("creation intent survives reclaim and newer publications; worker publishes only verified ID", async () => {
  const db = createPrismaClient({ url });
  const slugPrefix = "creation-test-";
  const slug = slugPrefix + randomUUID();
  try {
    await removePlaylistFixtures(db, slugPrefix);
    const festival = await db.festival.create({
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
          },
        },
      },
      include: { editions: true },
    });
    const publish = async (offset: number) => {
      const publication = await db.catalogPublication.create({
        data: {
          source: "INGESTION",
          sourceId: `creation:${randomUUID()}`,
          festivalSlug: slug,
          editionYear: 2027,
          actorLabel: "test",
          fields: ["lineup"],
          lineupChanged: true,
          evidence: { providers: ["spotify"] },
          createdAt: new Date(Date.UTC(2027, 0, 1, 0, 0, offset)),
        },
      });
      await db.catalogPlaylistRefresh.create({
        data: {
          publicationId: publication.id,
          festivalSlug: slug,
          requestedAt: new Date(Date.UTC(2000, 0, 1, 0, 0, offset)),
        },
      });
      return publication;
    };
    const plan = {
      playlist_url: "",
      edition_year: 2027,
      track_uris: ["spotify:track:" + "b".repeat(22)],
    };
    // Spotify refuses the first creation, so a newer publication may send it again.
    await publish(-1);
    let released!: SpotifyCreation;
    const refused = await runProviderWorker(databaseOf(db), "spotify", async (claim) => {
      await stagePlaylistPlan(databaseOf(db), claim, plan);
      const release = () =>
        spotifyCreationState(databaseOf(db), claim, "create-rejected", "", "403");
      await assert.rejects(release(), /No open creation/);
      const { marker } = await spotifyCreationState(databaseOf(db), claim, "reserve", "");
      released = await release();
      assert.deepEqual(released, {
        marker,
        sent: false,
        playlistId: null,
        lastRejectedStatus: 403,
      });
      await assert.rejects(release(), /No open creation/);
      throw Object.assign(Error("refused"), { stderr: "spotify_unauthorized" });
    });
    assert.equal(refused.status, "FAILED");
    const original = await publish(0);
    let lost!: PlaylistLease, intent!: SpotifyCreation;
    // The first run reserves the creation and then loses its lease.
    await assert.rejects(
      runProviderWorker(databaseOf(db), "spotify", async (claim) => {
        lost = claim;
        assert.equal(claim.publicationId, original.id);
        assert.deepEqual(await stagePlaylistPlan(databaseOf(db), claim, plan), plan);
        assert.deepEqual(
          await stagePlaylistPlan(databaseOf(db), claim, {
            other: "must not replace durable plan",
          }),
          plan,
        );
        intent = await spotifyCreationState(databaseOf(db), claim, "reserve", "");
        assert.deepEqual(intent, { ...released, sent: true });
        await assert.rejects(
          spotifyCreationState(databaseOf(db), claim, "reserve", ""),
          /already sent/,
        );
        await db.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "leaseExpiresAt" = (clock_timestamp()
AT TIME ZONE 'UTC') - interval '1 second' WHERE id = ${claim.id}`;
        await assert.rejects(
          spotifyCreationState(databaseOf(db), claim, "bind", "", "a".repeat(22)),
          PlaylistLeaseLostError,
        );
        await assert.rejects(
          spotifyCreationState(databaseOf(db), claim, "create-rejected", "", "403"),
          PlaylistLeaseLostError,
        );
      }),
      /Provider lease lost/,
    );
    const reclaimed = await runProviderWorker(databaseOf(db), "spotify", async (claim) => {
      assert.equal(claim.attempts, lost.attempts + 1);
      assert.deepEqual(await spotifyCreationState(databaseOf(db), claim, "read", ""), intent);
      await spotifyCreationState(databaseOf(db), claim, "bind", "", "a".repeat(22));
      await assert.rejects(
        spotifyCreationState(databaseOf(db), claim, "create-rejected", "", "403"),
        /No open creation/,
      );
      throw Object.assign(Error("unfinished"), { stderr: "spotify_readback_mismatch" });
    });
    assert.deepEqual(reclaimed, {
      status: "FAILED",
      provider: "spotify",
      jobId: lost.id,
      diagnostic: "playlist_worker_failed stage=setup reason=spotify_readback_mismatch",
    });

    const newer = await publish(1);
    const result = await runProviderWorker(databaseOf(db), "spotify", async (active, guard) => {
      assert.equal(active.publicationId, newer.id);
      await guard();
      const recovered = await spotifyCreationState(databaseOf(db), active, "read", "");
      assert.equal(recovered.marker, intent.marker);
      assert.equal(recovered.playlistId, "a".repeat(22));
      await assert.rejects(
        spotifyCreationState(databaseOf(db), active, "reserve", ""),
        /already sent/,
      );
      await spotifyCreationState(databaseOf(db), active, "bind", "", recovered.playlistId!);
      await stagePlaylistPlan(databaseOf(db), active, {
        ...plan,
        artists_count: 1,
        track_count: 1,
      });
      await publishSpotifyCheckpoint(databaseOf(db), active, {
        url: "https://open.spotify.com/playlist/" + recovered.playlistId,
        expectedUrl: "",
        artists: 1,
        tracks: 1,
      });
    });
    assert.equal(result.status, "SUCCEEDED");
    const binding = await db.festivalPlaylist.findUniqueOrThrow({
      where: { editionId_provider: { editionId: festival.editions[0].id, provider: "spotify" } },
    });
    assert.equal(binding.url, "https://open.spotify.com/playlist/" + "a".repeat(22));
    assert.equal(binding.trackCount, 1);
    assert.ok(binding.syncedAt);
  } finally {
    await removePlaylistFixtures(db, slugPrefix);
    await db.$disconnect();
  }
});
