import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import sitemap from "../app/sitemap.ts";
import { readOfflineCatalog } from "../lib/catalog/offline.ts";
import { readPublishedOfflineTrip } from "../lib/catalog/offline-trip.ts";
import { readCatalogueVersion, watchedTables } from "../lib/catalog/kept-reads.ts";
import { DatabaseCatalogRepository, getCatalog } from "../lib/catalog/repository.ts";
import { readSharedPlanFestivals } from "../lib/catalog/shared-plan-festivals.ts";
import { readSocialPreview } from "../lib/catalog/social-preview.ts";
import { db } from "../lib/db.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { catalogSeed, festival } from "./support/catalog.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { seedCatalog } from "./support/seed-catalog.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const operator = createPrismaClient();
// By default Prisma gives up on a transaction that needs two seconds to start or five seconds to finish.
const pastDefaultStartLimit = 2_500;
const pastDefaultRunLimit = 5_500;

test.before(() => seedCatalog(operator, catalogSeed));
test.after(() => Promise.all([db.$disconnect(), operator.$disconnect()]));

const read = async (options?: Parameters<typeof getCatalog>[0]) =>
  (await getCatalog(options)).festivals.find(({ slug }) => slug === festival.slug);

const isSeeded = (found?: { name: string } | null) => found?.name === festival.name;
const readSitemap = async () =>
  (await sitemap()).some(({ url }) => url.endsWith(`/festivals/${festival.slug}/`));
const readOffline = async () => (await readOfflineCatalog()).festivals.some(isSeeded);
const seededResults = (count: number) => Array(count).fill({ status: "fulfilled", value: true });

/** Holds up catalogue reads that already have their snapshot, like a slow cold start does. */
async function blockReads() {
  const locked = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const transaction = operator.$transaction(
    async (tx) => {
      await tx.$executeRaw`LOCK TABLE "Artist", "EditionLifecycleProposalSnapshot" IN ACCESS EXCLUSIVE MODE`;
      locked.resolve();
      await released.promise;
    },
    { timeout: 30_000 },
  );
  await Promise.race([locked.promise, transaction]);
  return async () => {
    released.resolve();
    await transaction;
  };
}

async function blockedReads() {
  const [{ count }] = await operator.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM pg_locks WHERE NOT granted`;
  return count;
}

async function waitForBlockedRead(count = 1) {
  while ((await blockedReads()) < count) await delay(20);
}

test("a burst of page requests outlasts a slow read on one connection", async () => {
  const release = await blockReads();
  const pages = Array.from({ length: 60 }, (_, index) =>
    read({ includeFreshness: index % 2 === 1 }),
  );
  const requests = Promise.allSettled(pages);
  await waitForBlockedRead();
  await delay(pastDefaultRunLimit);
  const connections = await blockedReads();
  await release();
  const results = await requests;
  assert.equal(results.filter(({ status }) => status === "rejected").length, 0);
  for (const result of results) {
    assert.ok(result.status === "fulfilled");
    assert.deepEqual(result.value?.headliners, festival.headliners);
  }
  assert.equal(connections, 1);
});

test("a read waits while other work holds every connection", async () => {
  const released = Promise.withResolvers<void>();
  const holders = Array.from({ length: 10 }, () => db.$transaction(() => released.promise));
  const request = read();
  const otherRequests = Promise.allSettled([
    readSitemap(),
    readOffline(),
    readPublishedOfflineTrip(festival.slug, 2027).then(isSeeded),
    readSocialPreview("festivals", festival.slug, "en", 2027).then(isSeeded),
    readSharedPlanFestivals(db, [festival.slug]).then((shared) => shared.some(isSeeded)),
  ]);
  await delay(pastDefaultStartLimit);
  released.resolve();
  await Promise.all(holders);
  assert.deepEqual((await request)?.headliners, festival.headliners);
  assert.deepEqual(await otherRequests, seededResults(5));
});

test("the sitemap and the offline catalogue outlast a slow read", async () => {
  const release = await blockReads();
  const requests = Promise.allSettled([readSitemap(), readOffline()]);
  await waitForBlockedRead(2);
  await delay(pastDefaultRunLimit);
  await release();
  assert.deepEqual(await requests, seededResults(2));
});

test("a request never receives a snapshot that is older than the request", async () => {
  const { slug, name } = festival;
  const release = await blockReads();
  try {
    const before = read();
    await waitForBlockedRead();
    await operator.festival.update({ where: { slug }, data: { name: `${name} renamed` } });
    const after = [read(), read({ includeFreshness: true })];
    await release();
    assert.equal((await before)?.name, name);
    for (const request of after) assert.equal((await request)?.name, `${name} renamed`);
  } finally {
    await release();
    await operator.festival.update({ where: { slug }, data: { name } });
  }
});

test("pages share a finished read until another process changes the catalogue", async () => {
  const options = { includeFreshness: true, includeComparisonTripFacts: true };
  const { slug, biography } = catalogSeed.artists[0];
  const first = await getCatalog(options);
  assert.ok((await getCatalog(options)) === first, "the next request reads the catalogue again");
  try {
    await operator.artist.update({ where: { slug }, data: { biography: "Changed elsewhere." } });
    const changed = await getCatalog(options);
    const artist = changed.artists.find((item) => item.slug === slug);
    assert.equal(artist?.biography, "Changed elsewhere.");
    assert.ok((await getCatalog(options)) === changed);
  } finally {
    await operator.artist.update({ where: { slug }, data: { biography } });
  }
});

test("the catalogue version follows each committed insert, update, replacement and delete", async () => {
  const { id: artistId } = await operator.artist.findFirstOrThrow();
  const link = { artistId, url: "https://artist.example.test/", label: "Site", source: "official" };
  const where = { artistId_url: { artistId, url: link.url } };
  let version = await readCatalogueVersion(operator);
  for (const change of [
    [operator.artistLink.create({ data: link })],
    [operator.artistLink.update({ where, data: { verified: true } })],
    [operator.artistLink.delete({ where }), operator.artistLink.create({ data: link })],
    [operator.artistLink.delete({ where })],
  ]) {
    await operator.$transaction(change);
    const next = await readCatalogueVersion(operator);
    assert.notEqual(next, version);
    assert.equal(await readCatalogueVersion(operator), next);
    version = next;
  }
});

test("every table of the catalogue read is watched or may be shown later", async () => {
  const client = createPrismaClient({
    log: [{ emit: "event", level: "query" }],
  }) as PrismaClient<Prisma.PrismaClientOptions, "query">;
  const tables = new Set<string>();
  client.$on("query", ({ query }) => {
    for (const [, table] of query.matchAll(/(?:FROM|JOIN)\s+(?:"public"\.)?"(\w+)"/g))
      tables.add(table);
  });
  const options = { includeFreshness: true, includeComparisonTripFacts: true };
  try {
    await new DatabaseCatalogRepository(client).read(options);
  } finally {
    await client.$disconnect();
  }
  const known: string[] = [
    ...watchedTables,
    // The time of the last source check. A finished check also changes "FestivalSource".
    "AdminAuditEntry",
    "ImporterRecipeCaptureRun",
    "IngestionAttempt",
    "IngestionCandidate",
    "IngestionEvidence",
    // Observations. Only the decision about one makes it public, and decisions are watched.
    "EditionLifecycleProposalSnapshot",
    "TicketOfferProposalSnapshot",
  ];
  assert.ok(tables.has("Artist") && tables.has("IngestionAttempt"));
  assert.deepEqual(
    [...tables].filter((table) => !known.includes(table)),
    [],
  );
});
