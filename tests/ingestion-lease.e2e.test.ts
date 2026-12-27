// test-suite: catalog-db
import { Prisma, type PrismaClient } from "@prisma/client";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  claimNextDueSource,
  completeRecipeSourceLease,
  markDeprecatedSources,
  releaseOwnedSourceLease,
  renewSourceLease,
} from "../lib/ingestion/lease.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { DatabaseCatalogRepository } from "../lib/catalog/repository.ts";
import { FAILURE_INTERVALS_SECONDS } from "../lib/ingestion/failure-policy.ts";
import { catalogSeed } from "./support/catalog.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { seedCatalog } from "./support/seed-catalog.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const first = createPrismaClient();
const second = createPrismaClient();
const slug = "lease-fixture-" + randomUUID().slice(0, 8);
const origin = `https://${slug}.example.test`;
const hour = 60 * 60_000;
const [ownerA, ownerB] = [randomUUID(), randomUUID()];
let id: string;
let scope: { sourceId: string; editionId: string; actorId: string };

const options = (owner: string, now = new Date()) => ({ owner, now, ttlMs: 60_000 });
const read = () => first.festivalSource.findUniqueOrThrow({ where: { id } });
const configure = (data: Prisma.FestivalSourceUncheckedUpdateInput = {}) =>
  first.festivalSource.update({
    where: { id },
    data: {
      enabled: true,
      parserKey: "manual_review",
      nextRunAt: new Date(),
      leaseOwner: null,
      leaseExpiresAt: null,
      leaseRecipeRevision: null,
      leaseRecipeGeneration: null,
      leaseRecipeAttemptId: null,
      ...data,
    },
  });
async function claim(db: PrismaClient, owner: string, now?: Date) {
  const claimed = await claimNextDueSource(db, options(owner, now));
  assert.equal(claimed?.kind, "recipe");
  assert(claimed?.kind === "recipe");
  assert.equal(claimed.lease.id, id);
  return claimed;
}
const expire = () =>
  first.$executeRaw`UPDATE "FestivalSource"
    SET "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second'
    WHERE id = ${id}`;

test.before(async () => {
  if (process.env.TEST_DB_TIMEZONE)
    for (const client of [first, second]) {
      const [session] = await client.$queryRaw<
        Array<{ zone: string }>
      >`SELECT current_setting('TimeZone') AS zone`;
      assert.equal(session.zone, process.env.TEST_DB_TIMEZONE);
    }
  const { editions, ...festival } = await first.festival.create({
    data: {
      slug,
      name: "Lease Fixture",
      country: "Test",
      countryCode: "DE",
      officialUrl: origin,
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    include: { editions: true },
  });
  const [edition] = editions;
  const source = await first.festivalSource.create({
    data: {
      festivalSlug: slug,
      festivalId: festival.id,
      editionId: edition.id,
      editionYear: 2027,
      url: origin + "/edition",
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86_400,
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  id = source.id;
  const actor = await first.user.create({
    data: { email: `${slug}@example.test`, role: "ADMIN" },
  });
  scope = { sourceId: id, editionId: edition.id, actorId: actor.id };
});
test.after(() => Promise.all([first.$disconnect(), second.$disconnect()]));

test("a due source is claimable only after a recipe was selected for it", async () => {
  assert.equal(await claimNextDueSource(first, options(ownerA)), null);
  const edition = { kind: "html", selector: "#year" };
  await registerRecipeDraft(
    first,
    scope,
    {
      version: 1,
      bindingId: "fixture",
      revision: 1,
      editionYear: 2027,
      origin,
      entryPath: "/edition",
      documentPaths: ["/edition"],
    },
    {
      version: 1,
      recipeId: "fixture",
      revision: 1,
      steps: [
        {
          id: "page",
          access: { kind: "entry" },
          format: "html",
          edition,
          fields: { lineup: { kind: "html", selector: ".act" } },
        },
      ],
    },
  );
  assert.equal(await claimNextDueSource(first, options(ownerA)), null, "a draft is not selected");
  await first.importerRecipeActivation.create({
    data: { sourceId: id, revision: 1, generation: 1 },
  });
  for (const data of [{ enabled: false }, { parserKey: null }]) {
    await configure(data);
    assert.equal(await claimNextDueSource(first, options(ownerA)), null);
  }
  await configure();
  const { lease, pin } = await claim(first, ownerA);
  const row = await read();
  assert.deepEqual(
    [row.leaseOwner, row.updatedAt, row.leaseRecipeAttemptId, row.leaseRecipeRevision],
    [ownerA, lease.updatedAt, pin.attemptId, 1],
  );
  assert.equal(await releaseOwnedSourceLease(first, lease), true);
  await first.importerRecipeActivation.update({
    where: { sourceId: id },
    data: { revision: null },
  });
  await configure();
  assert.equal(await claimNextDueSource(first, options(ownerA)), null, "deselection stops claims");
  await first.importerRecipeActivation.update({ where: { sourceId: id }, data: { revision: 1 } });
});

test("atomic claim excludes concurrent workers and fenced completion schedules the next run", async () => {
  await configure();
  const now = new Date();
  const claims = await Promise.all([
    claimNextDueSource(first, options(ownerA, now)),
    claimNextDueSource(second, options(ownerB, now)),
  ]);
  const [winner] = claims.filter((item) => item !== null);
  assert.equal(claims.filter((item) => item !== null).length, 1);
  assert(winner?.kind === "recipe");
  const { lease, pin } = winner;
  const failure = { ...lease, now, outcome: "fetch_error" as const };
  for (const stale of [
    { ...failure, owner: lease.owner === ownerA ? ownerB : ownerA },
    { ...failure, updatedAt: new Date(lease.updatedAt.getTime() + 1_000) },
  ])
    assert.equal(await completeRecipeSourceLease(first, stale, pin), false);
  assert.equal(await completeRecipeSourceLease(first, failure, pin), true);
  const failed = await read();
  assert.deepEqual([failed.consecutiveFailures, failed.lastError], [1, "fetch_error"]);
  assert.equal(failed.nextRunAt?.getTime(), now.getTime() + hour);
  assert.equal(
    await claimNextDueSource(second, options(ownerB, new Date(now.getTime() + hour - 1_000))),
    null,
  );

  const retry = await claim(second, ownerB, failed.nextRunAt!);
  const success = { ...retry.lease, now: failed.nextRunAt!, outcome: "success" as const };
  assert.equal(await completeRecipeSourceLease(second, success, retry.pin), true);
  const completed = await read();
  assert.deepEqual([completed.consecutiveFailures, completed.lastError], [0, null]);
  assert.equal(completed.nextRunAt?.getTime(), now.getTime() + 25 * hour);
});

test("an expired lease can be reclaimed but its old worker cannot acknowledge", async () => {
  await configure();
  const old = await claim(first, ownerA);
  await expire();
  const current = await claim(second, ownerB);
  const now = new Date();
  assert.equal(
    await completeRecipeSourceLease(first, { ...old.lease, now, outcome: "success" }, old.pin),
    false,
  );
  assert.equal(await releaseOwnedSourceLease(first, old.lease), false);
  assert.equal(
    await completeRecipeSourceLease(
      second,
      { ...current.lease, now, outcome: "parser_error" },
      current.pin,
    ),
    true,
  );
  assert.equal((await read()).lastError, "parser_error");
});

test("operator edits prevent an old worker from changing the schedule; release keeps them", async () => {
  await configure();
  const { lease, pin } = await claim(first, ownerA);
  const edited = await second.festivalSource.update({
    where: { id },
    data: { nextRunAt: new Date(Date.now() + 48 * hour), updatedAt: new Date(Date.now() + hour) },
  });
  const now = new Date();
  assert.equal(
    await completeRecipeSourceLease(first, { ...lease, now, outcome: "success" }, pin),
    false,
  );
  assert.deepEqual(await read(), edited);
  assert.equal(await releaseOwnedSourceLease(first, lease), true);
  assert.deepEqual(await read(), {
    ...edited,
    leaseOwner: null,
    leaseExpiresAt: null,
    leaseRecipeRevision: null,
    leaseRecipeGeneration: null,
    leaseRecipeAttemptId: null,
  });
  assert.equal(await releaseOwnedSourceLease(first, lease), false);
});

test("invalid claim arguments fail before database access", async () => {
  const unavailable = {
    $transaction: () => {
      throw new Error("database accessed");
    },
  } as unknown as PrismaClient;
  await assert.rejects(
    claimNextDueSource(unavailable, options("not-a-uuid")),
    /Invalid ingestion lease owner/,
  );
  await assert.rejects(
    claimNextDueSource(unavailable, { ...options(ownerA), ttlMs: 1 }),
    /Invalid ingestion lease duration/,
  );
});

test("renewal extends only expiry and fails closed on expiry, reclaim and edit", async () => {
  await configure();
  const { lease, pin } = await claim(first, ownerA);
  const before = await read();
  assert.equal(await renewSourceLease(first, { ...lease, owner: ownerB }, 30_000, pin), false);
  assert.equal(await renewSourceLease(first, lease, 120_000, pin), true);
  const renewed = await read();
  assert.ok(renewed.leaseExpiresAt! > before.leaseExpiresAt!);
  assert.deepEqual(renewed, { ...before, leaseExpiresAt: renewed.leaseExpiresAt });
  await expire();
  const expired = await read();
  assert.equal(await renewSourceLease(first, lease, 30_000, pin), false);
  assert.deepEqual(await read(), expired);
  const next = await claim(second, ownerB);
  assert.equal(await renewSourceLease(first, lease, 30_000, pin), false);
  await second.festivalSource.update({
    where: { id },
    data: { cadenceSeconds: 172_800, updatedAt: new Date(Date.now() + 60_000) },
  });
  assert.equal(await renewSourceLease(first, next.lease, 30_000, next.pin), false);
});

test("a concurrent edit holding the row lock prevents the queued renewal from changing it", async () => {
  await configure();
  const { lease, pin } = await claim(first, ownerA);
  const { leaseExpiresAt } = await read();
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const editing = second.$transaction(async (tx) => {
    await tx.festivalSource.update({
      where: { id },
      data: { cadenceSeconds: 86_400, updatedAt: new Date(Date.now() + 60_000) },
    });
    locked.resolve();
    await release.promise;
  });
  await locked.promise;
  const renewing = renewSourceLease(first, lease, 30_000, pin);
  release.resolve();
  await editing;
  assert.equal(await renewing, false);
  assert.deepEqual((await read()).leaseExpiresAt, leaseExpiresAt);
});

test("a changed failure schedule changes the stored retry times", async () => {
  await configure({ consecutiveFailures: 0, failureStartedAt: null });
  const schedule = FAILURE_INTERVALS_SECONDS as unknown as number[];
  const configured = schedule.splice(0, schedule.length, 60, 120);
  try {
    let at = new Date();
    for (const seconds of [60, 120, 120]) {
      const { lease, pin } = await claim(first, randomUUID(), at);
      const failure = { ...lease, now: at, outcome: "fetch_error" as const };
      assert.equal(await completeRecipeSourceLease(first, failure, pin), true);
      const { nextRunAt } = await read();
      assert.equal(nextRunAt!.getTime() - at.getTime(), seconds * 1_000);
      at = nextRunAt!;
    }
  } finally {
    schedule.splice(0, schedule.length, ...configured);
  }
});

test("failures step the retry up to weekly, deprecate after 21 days and recover on success", async () => {
  await seedCatalog(first, catalogSeed);
  await configure({ consecutiveFailures: 0, failureStartedAt: null, cadenceSeconds: 86_400 });
  const start = new Date();
  const attempt = async (at: Date, outcome: "fetch_error" | "success") => {
    const { lease, pin } = await claim(first, randomUUID(), at);
    assert.equal(await completeRecipeSourceLease(first, { ...lease, now: at, outcome }, pin), true);
    return read();
  };
  let at = start;
  for (const seconds of [3_600, 21_600, 86_400, 259_200, 604_800, 604_800]) {
    const row = await attempt(at, "fetch_error");
    assert.equal(row.nextRunAt!.getTime() - at.getTime(), seconds * 1_000);
    assert.equal(row.failureStartedAt!.getTime(), start.getTime());
    at = row.nextRunAt!;
  }
  const deprecated = async () => {
    const { festivals } = await new DatabaseCatalogRepository(first).read();
    return festivals.find((festival) => festival.slug === slug)?.sourceDeprecated;
  };
  // The deadline is marked even when the next weekly probe is later.
  const deadline = new Date(start.getTime() + 21 * 24 * hour);
  const nextProbe = new Date(deadline.getTime() + 24 * hour);
  await first.festivalSource.update({ where: { id }, data: { nextRunAt: nextProbe } });
  assert.equal(await markDeprecatedSources(first, new Date(deadline.getTime() - 1)), 0);
  assert.equal(await markDeprecatedSources(first, deadline), 1);
  assert.equal(await markDeprecatedSources(first, deadline), 0);
  assert.equal(await deprecated(), true);
  const { festivalId, editionId, editionYear, strategies, refreshPolicy } = await read();
  const alternative = await first.festivalSource.create({
    data: {
      festivalSlug: slug,
      festivalId,
      editionId,
      editionYear,
      strategies,
      refreshPolicy,
      url: origin + "/secondary",
      enabled: true,
    },
  });
  assert.equal(await deprecated(), false, "one healthy source keeps the edition monitored");
  await first.festivalSource.delete({ where: { id: alternative.id } });

  const recovered = await attempt(nextProbe, "success");
  assert.deepEqual(
    [recovered.deprecatedAt, recovered.failureStartedAt, recovered.consecutiveFailures],
    [null, null, 0],
  );
});
