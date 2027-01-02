import type { DatabaseReader } from "../lib/database.ts";
import { createPrismaClient, databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import {
  enqueuePlaylistRefresh,
  assertPlaylistRefreshLease,
  assertSpotifyPlanCurrent,
  PlaylistLeaseLostError,
  renewPlaylistRefreshLease,
  withPlaylistRefreshLease,
  spotifyCreationState,
  type PlaylistLease,
} from "../lib/catalog/playlist-queue.ts";
import {
  leasePlaylistJob,
  removePlaylistFixtures,
  whileWritesEndLeases,
} from "./support/playlist-fixtures.ts";

const url = process.env.DATABASE_URL;
if (!url || !/(?:test|integration)/i.test(new URL(url).pathname))
  throw new Error("A disposable test/integration DATABASE_URL is required");
const first = createPrismaClient();
const second = createPrismaClient();
async function expireLease(id: string) {
  await first.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "leaseExpiresAt" = (clock_timestamp()
AT TIME ZONE 'UTC') - interval '1 second' WHERE id = ${id}`;
}
let publicationId: string;
let jobId: string;

test("newer staged Spotify plan fences the old plan while both YouTube jobs remain failed", async () => {
  const slug = `spotify-supersession-${randomUUID()}`;
  const create = (year: number, createdAt: Date) =>
    first.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: randomUUID(),
        festivalSlug: slug,
        editionYear: year,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        createdAt,
      },
    });
  const old = await create(2027, new Date("2027-01-01"));
  const newer = await create(2027, new Date("2027-01-02"));
  const otherYear = await create(2028, new Date("2027-01-03"));
  const claim = { festivalSlug: slug, publicationId: old.id };
  for (const publication of [old, newer, otherYear]) {
    await first.catalogPlaylistRefresh.create({
      data: {
        publicationId: publication.id,
        festivalSlug: slug,
        status: "FAILED",
        retryAt: new Date("2099-01-01"),
      },
    });
  }
  await first.catalogPlaylistRefresh.update({
    where: { publicationId: otherYear.id },
    data: { desiredPlan: { edition_year: 2028 } },
  });
  await assertSpotifyPlanCurrent(databaseOf(first), claim); // no plan in newer current-year job
  await first.catalogPlaylistRefresh.update({
    where: { publicationId: newer.id },
    data: { desiredPlan: { edition_year: 2027, track_count: 110 } },
  });
  await assert.rejects(
    assertSpotifyPlanCurrent(databaseOf(first), claim),
    /Spotify plan superseded/,
  );
  await assertSpotifyPlanCurrent(databaseOf(second), {
    festivalSlug: slug,
    publicationId: newer.id,
  });
  const jobs = await first.catalogPlaylistRefresh.findMany({ where: { festivalSlug: slug } });
  assert.ok(jobs.every((job) => job.status === "FAILED" && job.leaseOwner === null));
});

test.before(async () => {
  const publication = await first.catalogPublication.create({
    data: {
      source: "INGESTION",
      sourceId: `playlist-queue-test:${randomUUID()}`,
      festivalSlug: `queue-test-${randomUUID()}`,
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
    },
  });
  publicationId = publication.id;
  const job = await enqueuePlaylistRefresh(databaseOf(first), publicationId);
  jobId = job.id;
});
// Publications are append-only; this suite runs only against a disposable database.
test.after(async () => {
  await removePlaylistFixtures(first, "queue-");
  await Promise.all([first.$disconnect(), second.$disconnect()]);
});

test("publication enqueue dedupes across clients and rejects non-lineup publications", async () => {
  const [a, b] = await Promise.all([
    enqueuePlaylistRefresh(databaseOf(first), publicationId),
    enqueuePlaylistRefresh(databaseOf(second), publicationId),
  ]);
  assert.equal(a.id, jobId);
  assert.equal(b.id, jobId);
  assert.equal(await first.catalogPlaylistRefresh.count({ where: { publicationId } }), 1);
  const noLineup = await first.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: `playlist-no-lineup:${randomUUID()}`,
      festivalSlug: "queue-test",
      editionYear: 2027,
      actorLabel: "test",
      fields: ["dates"],
      lineupChanged: false,
    },
  });
  await assert.rejects(
    enqueuePlaylistRefresh(databaseOf(first), noLineup.id),
    /lineup publication/,
  );
  const racePublication = await first.catalogPublication.create({
    data: {
      source: "INGESTION",
      sourceId: `playlist-race:${randomUUID()}`,
      festivalSlug: "queue-race",
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
    },
  });
  const [one, two] = await Promise.all([
    enqueuePlaylistRefresh(databaseOf(first), racePublication.id),
    enqueuePlaylistRefresh(databaseOf(second), racePublication.id),
  ]);
  assert.equal(one.id, two.id);
  assert.equal(
    await first.catalogPlaylistRefresh.count({ where: { publicationId: racePublication.id } }),
    1,
  );
});

// All lease scenarios use database time. No Spotify or live consumer is involved.
async function fencedFixture(ttlMs = 60_000) {
  const slug = `queue-fence-${randomUUID()}`;
  const festival = await first.festival.create({
    data: {
      slug,
      name: "Fence test",
      country: "Germany",
      countryCode: "DE",
      officialUrl: "https://example.test",
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "COMPLETE",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    include: { editions: true },
  });
  const publication = await first.catalogPublication.create({
    data: {
      source: "INGESTION",
      sourceId: `playlist-fence:${randomUUID()}`,
      festivalSlug: slug,
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
    },
  });
  const job = await enqueuePlaylistRefresh(databaseOf(first), publication.id);
  const claim = await leasePlaylistJob(first, job.id, ttlMs);
  return { claim, editionId: festival.editions[0].id, slug };
}

const playlistWrite =
  (editionId: string, url: string) =>
  async ({ orm }: DatabaseReader) => {
    await orm.public.FestivalPlaylist.upsert({
      create: { editionId, provider: "spotify", url },
      update: { url },
      conflictOn: ["editionId", "provider"],
    });
    return url;
  };

test("DB fence rejects wrong identities, expiry and reclaimed owners; the new owner writes", async () => {
  const { claim, editionId } = await fencedFixture();
  const write = playlistWrite(editionId, `https://example.test/${randomUUID()}`);
  for (const changed of [
    { festivalSlug: "wrong-festival" },
    { publicationId: jobId },
    { leaseOwner: randomUUID() },
    { attempts: claim.attempts + 1 },
  ]) {
    const wrong = { ...claim, ...changed };
    await assert.rejects(
      assertPlaylistRefreshLease(databaseOf(first), wrong),
      PlaylistLeaseLostError,
    );
    await assert.rejects(
      withPlaylistRefreshLease(databaseOf(first), wrong, write),
      PlaylistLeaseLostError,
    );
  }
  await assertPlaylistRefreshLease(databaseOf(first), claim);
  // A forged future expiry cannot bypass DB time.
  await first.catalogPlaylistRefresh.update({
    where: { id: claim.id },
    data: { leaseExpiresAt: new Date(0) },
  });
  await assert.rejects(
    assertPlaylistRefreshLease(databaseOf(first), {
      ...claim,
      leaseExpiresAt: new Date("2099-01-01"),
    }),
    PlaylistLeaseLostError,
  );
  await assert.rejects(
    withPlaylistRefreshLease(databaseOf(first), claim, write),
    PlaylistLeaseLostError,
  );
  // A new owner can write; the old owner and old attempt cannot.
  const reclaimed = await leasePlaylistJob(second, claim.id);
  await assert.rejects(
    withPlaylistRefreshLease(databaseOf(first), claim, write),
    PlaylistLeaseLostError,
  );
  // Matching the new owner alone cannot authorize the original attempt.
  await assert.rejects(
    withPlaylistRefreshLease(
      databaseOf(first),
      { ...claim, leaseOwner: reclaimed.leaseOwner },
      write,
    ),
    PlaylistLeaseLostError,
  );
  assert.equal(await first.festivalPlaylist.count({ where: { editionId } }), 0);
  const result = await withPlaylistRefreshLease(databaseOf(second), reclaimed, write);
  assert.equal(
    (
      await first.festivalPlaylist.findUniqueOrThrow({
        where: { editionId_provider: { editionId, provider: "spotify" } },
      })
    ).url,
    result,
  );
});

test("DB fence rolls back catalog writes on callback error and expiry during transaction", async () => {
  const { claim, editionId } = await fencedFixture();
  const write = playlistWrite(editionId, `https://example.test/${randomUUID()}`);
  await assert.rejects(
    withPlaylistRefreshLease(databaseOf(first), claim, async (tx) => {
      await write(tx);
      throw new Error("write failed");
    }),
    /write failed/,
  );
  assert.equal(await first.festivalPlaylist.count({ where: { editionId } }), 0);
  assert.equal(
    (await first.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } })).status,
    "RUNNING",
  );
  // Shorten only the test fixture's lease; the callback itself never mutates it.
  await first.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "leaseExpiresAt" = (clock_timestamp()
AT TIME ZONE 'UTC') + interval '0.3 seconds' WHERE id = ${claim.id}`;
  await assert.rejects(
    withPlaylistRefreshLease(databaseOf(first), claim, async (tx) => {
      await write(tx);
      await pause(400);
    }),
    PlaylistLeaseLostError,
  );
  assert.equal(await first.festivalPlaylist.count({ where: { editionId } }), 0);
  assert.equal(
    (await first.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } })).status,
    "RUNNING",
  );
});

test("DB fence refuses unleased existing RUNNING and any RUNNING sibling", async () => {
  const { claim, editionId, slug } = await fencedFixture();
  const existingPublication = await first.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: `playlist-fence-existing:${randomUUID()}`,
      festivalSlug: slug,
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
    },
  });
  const existing = await enqueuePlaylistRefresh(databaseOf(first), existingPublication.id);
  await first.catalogPlaylistRefresh.update({
    where: { id: existing.id },
    data: { status: "RUNNING", attempts: 1 },
  });
  await assert.rejects(
    assertPlaylistRefreshLease(databaseOf(first), claim),
    PlaylistLeaseLostError,
  );
  await assert.rejects(
    renewPlaylistRefreshLease(databaseOf(first), claim, 60_000),
    PlaylistLeaseLostError,
  );
  await assert.rejects(
    withPlaylistRefreshLease(
      databaseOf(first),
      claim,
      playlistWrite(editionId, "https://example.test/existing"),
    ),
    PlaylistLeaseLostError,
  );
  await first.catalogPlaylistRefresh.update({
    where: { id: claim.id },
    data: { status: "SUCCEEDED" },
  });
  const forged = { ...claim, id: existing.id, publicationId: existing.publicationId };
  await assert.rejects(
    assertPlaylistRefreshLease(databaseOf(first), forged),
    PlaylistLeaseLostError,
  );
  await assert.rejects(
    renewPlaylistRefreshLease(databaseOf(first), forged, 60_000),
    PlaylistLeaseLostError,
  );
  assert.equal(await first.festivalPlaylist.count({ where: { editionId } }), 0);
});

test("renewal preserves attempt identity, extends from DB time, and serializes concurrent renewals", async () => {
  const { claim } = await fencedFixture(10_000);
  const initial = await first.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } });
  for (const change of [
    { leaseOwner: randomUUID() },
    { attempts: claim.attempts + 1 },
    { publicationId: jobId },
    { festivalSlug: "wrong" },
  ]) {
    await assert.rejects(
      renewPlaylistRefreshLease(databaseOf(second), { ...claim, ...change }, 60_000),
      PlaylistLeaseLostError,
    );
  }
  const renewals = await Promise.all([
    renewPlaylistRefreshLease(databaseOf(first), claim, 60_000),
    renewPlaylistRefreshLease(databaseOf(second), claim, 120_000),
  ]);
  assert.ok(renewals.every((renewed) => renewed.leaseExpiresAt > claim.leaseExpiresAt));
  const row = await first.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } });
  assert.equal(
    row.leaseExpiresAt!.getTime(),
    Math.max(...renewals.map((renewed) => renewed.leaseExpiresAt.getTime())),
  );
  assert.ok(row.leaseExpiresAt!.getTime() - row.updatedAt.getTime() > 119_000);
  assert.ok(row.leaseExpiresAt!.getTime() - row.updatedAt.getTime() <= 120_000);
  assert.equal(row.startedAt!.getTime(), initial.startedAt!.getTime());
  assert.equal(row.attempts, initial.attempts);
  assert.equal(row.leaseOwner, initial.leaseOwner);
  // The original handle remains valid: caller expiry is not authoritative.
  await assertPlaylistRefreshLease(databaseOf(first), claim);
  await expireLease(claim.id);
  await assert.rejects(
    renewPlaylistRefreshLease(databaseOf(first), claim, 60_000),
    PlaylistLeaseLostError,
  );
  await leasePlaylistJob(second, claim.id);
  await assert.rejects(
    renewPlaylistRefreshLease(databaseOf(first), claim, 60_000),
    PlaylistLeaseLostError,
  );
});

test("renewal checks live DB expiry after waiting for the festival and row locks", async () => {
  const { claim, slug } = await fencedFixture();
  let pending!: Promise<unknown>;
  await first.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(210, hashtext(${slug}))`;
    await tx.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "leaseExpiresAt" = (clock_timestamp()
AT TIME ZONE 'UTC') + interval '100 milliseconds' WHERE id = ${claim.id}`;
    pending = assert.rejects(
      renewPlaylistRefreshLease(databaseOf(second), claim, 60_000),
      PlaylistLeaseLostError,
    );
    await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.2)`;
  });
  await pending;
});

test("renewal caps expiry at two hours from startedAt and cannot restart that lifetime", async () => {
  const { claim } = await fencedFixture();
  await first.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "startedAt" = (clock_timestamp() AT
TIME ZONE 'UTC') - interval '119 minutes' WHERE id = ${claim.id}`;
  const aged = await first.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } });
  const renewed = await renewPlaylistRefreshLease(databaseOf(first), claim, 3_600_000);
  assert.equal(renewed.leaseExpiresAt.getTime(), aged.startedAt!.getTime() + 7_200_000);
  const again = await renewPlaylistRefreshLease(databaseOf(second), claim, 3_600_000);
  assert.equal(again.leaseExpiresAt.getTime(), renewed.leaseExpiresAt.getTime());
  // Even a future leaseExpiresAt cannot bypass the absolute lifetime.
  await first.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "startedAt" = (clock_timestamp() AT
TIME ZONE 'UTC') - interval '2 hours', "leaseExpiresAt" = (clock_timestamp()
AT TIME ZONE 'UTC') + interval '1 hour' WHERE id = ${claim.id}`;
  await assert.rejects(
    renewPlaylistRefreshLease(databaseOf(first), claim, 1_000),
    PlaylistLeaseLostError,
  );
  await assert.rejects(
    assertPlaylistRefreshLease(databaseOf(first), claim),
    PlaylistLeaseLostError,
  );
  await assert.rejects(
    withPlaylistRefreshLease(databaseOf(first), claim, async () => {
      assert.fail("max lifetime must fence callback");
    }),
    PlaylistLeaseLostError,
  );
});

test("maximum lifetime during callback rolls back catalog writes", async () => {
  const { claim, editionId } = await fencedFixture();
  await first.$executeRaw`UPDATE "CatalogPlaylistRefresh" SET "startedAt" = (clock_timestamp() AT
TIME ZONE 'UTC') - interval '2 hours' + interval '0.3 seconds' WHERE id =
${claim.id}`;
  await assert.rejects(
    withPlaylistRefreshLease(databaseOf(first), claim, async (tx) => {
      await playlistWrite(editionId, "https://example.test/lifetime")(tx);
      await pause(400);
    }),
    PlaylistLeaseLostError,
  );
  assert.equal(await first.festivalPlaylist.count({ where: { editionId } }), 0);
  assert.equal(
    (await first.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } })).status,
    "RUNNING",
  );
});

test("persisted publication/festival mismatch blocks renewal and writes", async () => {
  const { claim } = await fencedFixture();
  const slug = `queue-mismatch-${randomUUID()}`;
  await first.catalogPlaylistRefresh.update({
    where: { id: claim.id },
    data: { festivalSlug: slug },
  });
  const mismatched = { ...claim, festivalSlug: slug };
  await assert.rejects(
    renewPlaylistRefreshLease(databaseOf(first), mismatched, 60_000),
    PlaylistLeaseLostError,
  );
  await assert.rejects(
    withPlaylistRefreshLease(databaseOf(first), mismatched, async () => {
      assert.fail("mismatch must fence writes");
    }),
    PlaylistLeaseLostError,
  );
});

test("a creation intent is shared by the jobs of an edition and is not stored without a lease", async () => {
  const { claim, slug } = await fencedFixture();
  const database = databaseOf(first);
  const creation = (
    lease: PlaylistLease,
    action: "read" | "reserve" | "bind",
    playlistId?: string,
  ) => spotifyCreationState(database, lease, action, "", playlistId);
  await assert.rejects(
    whileWritesEndLeases(first, () => creation(claim, "reserve")),
    PlaylistLeaseLostError,
  );
  const intent = await creation(claim, "read");
  assert.equal(intent.sent, false);
  assert.deepEqual(await creation(claim, "reserve"), { ...intent, sent: true });
  await first.catalogPlaylistRefresh.update({
    where: { id: claim.id },
    data: { status: "FAILED", leaseOwner: null, leaseExpiresAt: null },
  });
  const publication = await first.catalogPublication.create({
    data: {
      source: "INGESTION",
      sourceId: `playlist-fence:${randomUUID()}`,
      festivalSlug: slug,
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
    },
  });
  const { id } = await enqueuePlaylistRefresh(database, publication.id);
  const newer = await leasePlaylistJob(first, id);
  await assert.rejects(creation(newer, "reserve"), /already sent/);
  const bound = await creation(newer, "bind", "a".repeat(22));
  assert.deepEqual(bound, { ...intent, sent: true, playlistId: "a".repeat(22) });
  await assert.rejects(creation(newer, "bind", "b".repeat(22)), /identity mismatch/);
});
