import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { createPostgresRecipeOriginBudget } from "../lib/ingestion/recipes/postgres-origin-budget.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db1 = createPrismaClient();
const db2 = createPrismaClient();
test.after(async () => Promise.all([db1.$disconnect(), db2.$disconnect()]));

async function databaseEpochMs() {
  const [row] = await db2.$queryRaw<[{ epoch: string }]>`
    SELECT extract(epoch FROM clock_timestamp())::text AS epoch
  `;
  return Math.floor(Number(row.epoch) * 1000);
}

const body = '<h1 id="year">2027</h1><p class="artist">Fixture</p>';
const page = (stream: BodyInit = body) =>
  new Response(stream, { headers: { "content-type": "text/html" } });
function binding(origin: string, id: string, revision = 1) {
  return {
    version: 1,
    bindingId: id,
    revision,
    editionYear: 2027,
    origin,
    entryPath: "/edition",
    documentPaths: ["/edition"],
  };
}

test("two clients share the origin slot through body reads and backoff across revisions", async () => {
  const origin = "https://shared-budget.example.test";
  const firstBinding = binding(origin, "first");
  const secondBinding = binding(origin, "second", 2);
  const reading = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const acquireFirst = createProgramAcquirer(
    async () =>
      page(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            reading.resolve();
            await finish.promise;
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          },
        }),
      ),
    createPostgresRecipeOriginBudget(databaseOf(db1)),
    () => 1,
  );
  let starts = 0;
  let throttled = true;
  const acquireSecond = createProgramAcquirer(
    async () => {
      starts++;
      return throttled
        ? new Response(null, { status: 503, headers: { "Retry-After": "30" } })
        : page();
    },
    createPostgresRecipeOriginBudget(databaseOf(db2)),
    () => 2,
  );

  const first = acquireFirst(firstBinding);
  try {
    await Promise.race([reading.promise, first.then(() => assert.fail("no body read"))]);
    const busy = await acquireSecond(secondBinding);
    assert.deepEqual(busy.failures, [{ reason: "originBusy", stepId: "entry" }]);
    assert.equal(starts, 0);
  } finally {
    finish.resolve();
    assert.equal((await first).captures[0].body, body);
  }
  const before = await databaseEpochMs();
  assert.deepEqual((await acquireSecond(secondBinding)).failures, [
    { reason: "http", status: 503, stepId: "entry" },
  ]);
  const after = await databaseEpochMs();
  const paused = (await acquireFirst({ ...firstBinding, revision: 3 })).failures[0];
  assert.ok(paused?.reason === "originPaused");
  assert.ok(paused.retryAt >= before + 30_000);
  assert.ok(paused.retryAt <= after + 30_000);
  assert.equal(starts, 1);

  // Simulate the pause elapsing against DB time, without waiting or mocking either worker's clock.
  await db1.$executeRaw`
    UPDATE "ImporterRecipeOriginBudget"
    SET "retryAtMs" = floor(extract(epoch FROM clock_timestamp()) * 1000)
    WHERE "origin" = ${origin}
  `;
  throttled = false;
  assert.equal((await acquireSecond(secondBinding)).captures.length, 1);
  assert.equal(starts, 2);
});

test("expired owners cannot clear or pause a replacement; other origins can run concurrently", async () => {
  const origin = "https://expired-budget.example.test";
  const a = createPostgresRecipeOriginBudget(databaseOf(db1));
  const b = createPostgresRecipeOriginBudget(databaseOf(db2));
  const first = await a(origin);
  assert.ok("finish" in first);
  const other = await b("https://other-budget.example.test");
  assert.ok("finish" in other);
  assert.equal(await other.finish(), true);

  await db1.$executeRaw`
    UPDATE "ImporterRecipeOriginBudget" SET "expiresAt" = clock_timestamp() - interval '1 second'
    WHERE "origin" = ${origin}
  `;
  assert.equal(await first.finish("120"), false);
  const replacement = await b(origin);
  assert.ok("finish" in replacement);
  assert.equal(await first.finish("120"), false);
  assert.deepEqual(await a(origin), { reason: "originBusy" });
  assert.equal(await replacement.finish(), true);
  const next = await a(origin);
  assert.ok("finish" in next);
  assert.equal(await next.finish(), true);
});

test("a lost request fence cannot yield a capture or refresh evidence", async () => {
  const origin = "https://lost-budget.example.test";
  const acquire = createProgramAcquirer(
    async () => {
      await db2.$executeRaw`
        UPDATE "ImporterRecipeOriginBudget" SET "expiresAt" = clock_timestamp() - interval '1 second'
        WHERE "origin" = ${origin}
      `;
      return page();
    },
    createPostgresRecipeOriginBudget(databaseOf(db1)),
  );
  const result = await acquire(binding(origin, "lost"));
  assert.deepEqual(result.captures, []);
  assert.deepEqual(result.failures, [{ reason: "deadline", stepId: "entry" }]);
});

const week = 7 * 86_400_000;
const pausePrefix = "https://retry-after-";
/** These pauses last for days, so a row that stays behind would block the next run. */
const deletePauses = () =>
  db1.importerRecipeOriginBudget.deleteMany({ where: { origin: { startsWith: pausePrefix } } });

test("one Retry-After header pauses an origin for at most seven days", async (t) => {
  await deletePauses();
  t.after(deletePauses);
  const shorter = new Date(Date.now() + 5 * 86_400_000).toUTCString();
  const cases: [name: string, header: string, wait: (now: number) => number][] = [
    ["far-date", "Fri, 01 Jan 2100 00:00:00 GMT", () => week],
    ["many-seconds", "9".repeat(20), () => week],
    ["shorter-date", shorter, (now) => Date.parse(shorter) - now],
    ["shorter-seconds", "518400", () => 518_400_000],
  ];
  for (const [name, header, wait] of cases) {
    const target = binding(`${pausePrefix}${name}.example.test`, name);
    let starts = 0;
    const acquire = createProgramAcquirer(
      async () => {
        starts++;
        return new Response(null, { status: 503, headers: { "Retry-After": header } });
      },
      createPostgresRecipeOriginBudget(databaseOf(db1)),
    );
    const before = await databaseEpochMs();
    assert.deepEqual((await acquire(target)).failures, [
      { reason: "http", status: 503, stepId: "entry" },
    ]);
    const after = await databaseEpochMs();
    const [paused] = (await acquire(target)).failures;
    assert.ok(paused?.reason === "originPaused", name);
    assert.ok(paused.retryAt >= before + wait(before), name);
    assert.ok(paused.retryAt <= after + wait(after), name);
    assert.equal(starts, 1);
  }
});

test("a stored pause beyond seven days does not block the origin and is replaced", async (t) => {
  await deletePauses();
  t.after(deletePauses);
  const origin = `${pausePrefix}stored.example.test`;
  const where = { origin };
  const storePause = async (wait: number) => {
    const retryAtMs = BigInt((await databaseEpochMs()) + wait);
    await db1.importerRecipeOriginBudget.upsert({
      where,
      create: { origin, retryAtMs },
      update: { retryAtMs },
    });
  };
  let response = new Response(null, { status: 503, headers: { "Retry-After": "30" } });
  const acquire = createProgramAcquirer(
    async () => response,
    createPostgresRecipeOriginBudget(databaseOf(db1)),
  );
  const check = async () => (await acquire(binding(origin, "stored"))).failures[0]?.reason;

  await storePause(week - 60_000);
  assert.equal(await check(), "originPaused");

  await storePause(week + 60_000);
  assert.equal(await check(), "http");
  const { retryAtMs } = await db1.importerRecipeOriginBudget.findUniqueOrThrow({ where });
  assert.ok(Number(retryAtMs) <= (await databaseEpochMs()) + 30_000);
  assert.equal(await check(), "originPaused");

  // Without a new pause, the old one must not block the origin again during its last seven days.
  await storePause(week + 60_000);
  response = page();
  assert.equal(await check(), undefined);
  const cleared = await db1.importerRecipeOriginBudget.findUniqueOrThrow({ where });
  assert.equal(cleared.retryAtMs, BigInt(0));
});
