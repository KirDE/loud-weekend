import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Database } from "../lib/database.ts";
import {
  assertPlaylistRefreshLease,
  PlaylistLeaseLostError,
  renewPlaylistRefreshLease,
  spotifyCreationState,
  withPlaylistRefreshLease,
} from "../lib/catalog/playlist-queue.ts";
import { providerRetryDelay } from "../lib/catalog/playlist-provider-worker.ts";

const lease = {
  id: "job",
  publicationId: "publication",
  festivalSlug: "festival",
  attempts: 1,
  leaseOwner: randomUUID(),
  leaseExpiresAt: new Date(),
};
const unavailable = {
  transaction() {
    throw new Error("database accessed");
  },
} as unknown as Database;

test("fencing APIs reject malformed lease identity before DB access", async () => {
  for (const change of [
    { id: "" },
    { publicationId: "" },
    { festivalSlug: "" },
    { attempts: 0 },
    { attempts: 1.5 },
    { leaseOwner: "bad" },
    { leaseExpiresAt: new Date("invalid") },
  ]) {
    const invalid = { ...lease, ...change };
    await assert.rejects(
      assertPlaylistRefreshLease(unavailable, invalid),
      /Invalid playlist lease/,
    );
    await assert.rejects(
      withPlaylistRefreshLease(unavailable, invalid, async () => {
        assert.fail("write called");
      }),
      /Invalid playlist lease/,
    );
    await assert.rejects(
      renewPlaylistRefreshLease(unavailable, invalid, 60_000),
      /Invalid playlist lease/,
    );
    await assert.rejects(
      spotifyCreationState(unavailable, invalid, "reserve", ""),
      /Invalid playlist lease/,
    );
  }
});

test("creation state rejects unsafe binding requests and propagates lease loss", async () => {
  await assert.rejects(
    spotifyCreationState(unavailable, lease, "bind", "", "bad"),
    /Invalid creation state request/,
  );
  // Other answers do not prove that no playlist exists.
  for (const status of [undefined, "200", "408", "409", "500"])
    await assert.rejects(
      spotifyCreationState(unavailable, lease, "create-rejected", "", status),
      /Invalid creation state request/,
    );
  await assert.rejects(
    spotifyCreationState(
      unavailable,
      lease,
      "reserve",
      "https://open.spotify.com/playlist/" + "a".repeat(22),
    ),
    /Invalid creation state request/,
  );
  const lost = {
    transaction() {
      throw new PlaylistLeaseLostError();
    },
  } as unknown as Database;
  await assert.rejects(spotifyCreationState(lost, lease, "reserve", "NEW"), PlaylistLeaseLostError);
});

test("failures wait one minute, then twice as long up to a day; checkpoints always wait one minute", () => {
  const minutes = (attempt: number, error: unknown) => providerRetryDelay(attempt, error) / 60_000;
  assert.deepEqual(
    [1, 2, 3, 11, 12, 100].map((attempt) => minutes(attempt, Error("synthetic"))),
    [1, 2, 4, 1024, 1440, 1440],
  );
  assert.equal(minutes(12, { code: 2, stderr: "youtube_quota_bound_reached\n" }), 1);
  assert.equal(minutes(12, { code: 3, stderr: "youtube_insert_readback_failed\n" }), 1);
});

test("renewal bounds TTL before database access", async () => {
  for (const ttlMs of [999, 3_600_001, 1_000.5, NaN, Infinity]) {
    await assert.rejects(
      renewPlaylistRefreshLease(unavailable, lease, ttlMs),
      /Invalid playlist lease duration/,
    );
  }
  for (const ttlMs of [1_000, 3_600_000]) {
    await assert.rejects(renewPlaylistRefreshLease(unavailable, lease, ttlMs), /database accessed/);
  }
});

test("renewal propagates lease loss and database failures", async () => {
  const lost = {
    transaction() {
      throw new PlaylistLeaseLostError();
    },
  } as unknown as Database;
  await assert.rejects(renewPlaylistRefreshLease(lost, lease, 60_000), PlaylistLeaseLostError);
  await assert.rejects(renewPlaylistRefreshLease(unavailable, lease, 60_000), /database accessed/);
});
