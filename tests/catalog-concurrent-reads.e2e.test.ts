import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getCatalog } from "../lib/catalog/repository.ts";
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

/** Holds up catalogue reads that already have their snapshot, like a slow cold start does. */
async function blockReads() {
  const locked = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const transaction = operator.$transaction(
    async (tx) => {
      await tx.$executeRaw`LOCK TABLE "Artist" IN ACCESS EXCLUSIVE MODE`;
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

async function waitForBlockedRead() {
  while (!(await blockedReads())) await delay(20);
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
  await delay(pastDefaultStartLimit);
  released.resolve();
  await Promise.all(holders);
  assert.deepEqual((await request)?.headliners, festival.headliners);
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
