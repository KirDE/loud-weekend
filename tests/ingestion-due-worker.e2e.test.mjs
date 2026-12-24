// test-suite: due-worker
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readCatalog } from "../lib/catalog/repository.ts";
import { notificationEventsForChanges } from "../lib/ingestion/notification-events.ts";
import { drainIngestionNotificationOutbox } from "../lib/ingestion/notification-outbox.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { proposedCandidate } from "./support/proposed-candidate.ts";
import { archiveFixtureBinding, archiveFixtureRecipe } from "./support/recipe-archive-watch.ts";
import { catalogSeed } from "./support/catalog.ts";
import { seedCatalog } from "./support/seed-catalog.ts";
import { publishStaged, stageCandidate } from "./support/staged-candidate.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "due-worker-" + randomUUID().slice(0, 8);
// The reserved .test domain never resolves, so every collection fails without network traffic.
const origin = `https://${slug}.example.test`;
const page = origin + "/edition";
let sourceId;
let dir;

function run(...extra) {
  return spawnSync(
    process.execPath,
    ["scripts/ingest-festivals.mjs", "--db-due", "--publish", "--output=" + dir, ...extra],
    { encoding: "utf8", env: { ...process.env, NOTIFICATION_EVENTS_URL: "" } },
  );
}
const read = () => db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } });
const makeDue = () =>
  db.festivalSource.update({
    where: { id: sourceId },
    data: { nextRunAt: new Date(Date.now() - 1000), leaseOwner: null, leaseExpiresAt: null },
  });

/** Reject one kind of write in the disposable database while the check runs. */
async function rejecting(table, event, condition, check) {
  await db.$executeRawUnsafe(
    `CREATE FUNCTION due_worker_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF ${condition} THEN RAISE EXCEPTION 'injected write failure'; END IF; RETURN NEW; END $$`,
  );
  await db.$executeRawUnsafe(
    `CREATE TRIGGER due_worker_reject BEFORE ${event} ON "${table}"
      FOR EACH ROW EXECUTE FUNCTION due_worker_reject()`,
  );
  try {
    await check();
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER due_worker_reject ON "${table}"`);
    await db.$executeRawUnsafe("DROP FUNCTION due_worker_reject()");
  }
}

test.before(async () => {
  if (process.env.TEST_DB_TIMEZONE) {
    const [session] = await db.$queryRaw`SELECT current_setting('TimeZone') AS "TimeZone"`;
    assert.equal(session.TimeZone, process.env.TEST_DB_TIMEZONE);
  }
  await seedCatalog(db, catalogSeed);
  dir = await mkdtemp(path.join(tmpdir(), "due-worker-"));
  const { id: festivalId, editions } = await db.festival.create({
    data: {
      slug,
      name: "Worker Fixture",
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
  const source = await db.festivalSource.create({
    data: {
      festivalSlug: slug,
      festivalId,
      editionId: editions[0].id,
      url: page,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      enabled: true,
      editionYear: 2027,
      configurationBackfilledAt: new Date(),
      nextRunAt: new Date(Date.now() - 1000),
    },
  });
  sourceId = source.id;
});
test.after(async () => {
  // Recipe drafts and captures are immutable, so the source stays in the disposable database.
  await db.festivalSource.updateMany({ where: { festivalSlug: slug }, data: { enabled: false } });
  await db.$disconnect();
  await rm(dir, { recursive: true, force: true });
});

test("a due source without a selected recipe is never claimed or fetched", async () => {
  const before = await read();
  const idle = run();
  assert.equal(idle.status, 0, idle.stderr);
  assert.deepEqual(JSON.parse(idle.stdout), { status: "NO_DUE_SOURCES", attempted: 0 });
  assert.deepEqual(await read(), before);
});

test("a failed collection reports its stage, writes the summary and backs off", async () => {
  const { editionId } = await read();
  const actor = await db.user.create({ data: { email: slug + "-a@example.test", role: "ADMIN" } });
  await registerRecipeDraft(
    db,
    { sourceId, editionId, actorId: actor.id },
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
          edition: { kind: "html", selector: "#year" },
          fields: { lineup: { kind: "html", selector: ".act" } },
        },
      ],
    },
  );
  await db.importerRecipeActivation.create({ data: { sourceId, revision: 1, generation: 1 } });
  const failed = run("--max-fetch-errors=0");
  assert.equal(failed.status, 2, failed.stderr);
  assert.deepEqual(failed.stderr.match(/db_due_failure_stage=\w+/g), [
    "db_due_failure_stage=fetch",
  ]);
  const summary = JSON.parse(failed.stdout);
  assert.deepEqual(summary, JSON.parse(await readFile(path.join(dir, "summary.json"), "utf8")));
  assert.equal(summary.status, "FAILED");
  assert.equal(summary.attempted, 1);
  assert.equal(summary.fetchErrors, 1);
  assert.equal(summary.published, 0);
  const row = await read();
  assert.equal(row.leaseOwner, null);
  assert.equal(row.consecutiveFailures, 1);
  assert.equal(row.lastError, "fetch_error");
  assert.ok(row.nextRunAt > new Date());
  assert.deepEqual(JSON.parse(run().stdout), { status: "NO_DUE_SOURCES", attempted: 0 });
});

test("retired and unknown controls are rejected before a claim", async () => {
  await makeDue();
  const before = await read();
  for (const option of ["--force", "--fixture=page.html", "--max-fetch-errors=1"]) {
    const invalid = run(option);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Unknown importer option/);
  }
  assert.deepEqual(await read(), before);
});

test("a rejected claim changes nothing and names its stage", async () => {
  await makeDue();
  const before = await read();
  await rejecting("RecipeAttemptPin", "INSERT", `NEW."sourceId" = '${sourceId}'`, async () => {
    const failed = run();
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /db_due_failure_stage=claim/);
    assert.match(failed.stderr, /injected write failure/);
  });
  assert.deepEqual(await read(), before);
});

test("a failing acknowledgement releases the lease without recording an observation", async () => {
  await makeDue();
  const before = await read();
  const acknowledges = `NEW."lastAttemptAt" IS DISTINCT FROM OLD."lastAttemptAt"`;
  await rejecting("FestivalSource", "UPDATE", acknowledges, async () => {
    const failed = run();
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /injected write failure/);
  });
  const { updatedAt: _claimed, ...after } = await read();
  const { updatedAt: _before, ...expected } = before;
  assert.deepEqual(after, expected);
});

/** Run the real scheduler entry; only its output directory leaves the production root. */
function runScheduledTick() {
  const redirect = `import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const { mkdtemp } = fs;
    fs.mkdtemp = () => mkdtemp(${JSON.stringify(path.join(dir, "tick-"))});
    syncBuiltinESMExports();`;
  const preload = "data:text/javascript," + encodeURIComponent(redirect);
  return spawnSync(process.execPath, ["--import", preload, "scripts/db-due-tick.mjs"], {
    encoding: "utf8",
    env: { ...process.env, NOTIFICATION_EVENTS_URL: "" },
  });
}

test("a scheduler tick is recorded as SCHEDULE and a direct call as MANUAL", async () => {
  const { editionId } = await read();
  const actor = await db.user.create({ data: { email: slug + "-t@example.test", role: "ADMIN" } });
  // An archive watch stores an ingestion run even when the page cannot be fetched.
  await registerRecipeDraft(
    db,
    { sourceId, editionId, actorId: actor.id },
    {
      ...archiveFixtureBinding(origin),
      revision: 2,
      entryPath: "/edition",
      documentPaths: ["/edition"],
    },
    { ...archiveFixtureRecipe, revision: 2 },
  );
  await db.importerRecipeActivation.update({
    where: { sourceId },
    data: { revision: 2, generation: 2 },
  });
  const triggers = async () => {
    const runs = await db.ingestionRun.findMany({
      where: { attempts: { some: { festivalSlug: slug } } },
      orderBy: { startedAt: "asc" },
    });
    return runs.map(({ trigger }) => trigger);
  };
  await makeDue();
  const tick = runScheduledTick();
  assert.match(
    tick.stdout,
    /^DB_DUE_TICK .*fetch_error=1 drain_ok=1 .*stage=fetch import_failed=0$/m,
    tick.stderr,
  );
  assert.deepEqual(await triggers(), ["SCHEDULE"]);
  await makeDue();
  assert.equal(run("--max-fetch-errors=0").status, 2);
  assert.deepEqual(await triggers(), ["SCHEDULE", "MANUAL"]);
});

test("a published event waits in the outbox and the independent drain records it once", async () => {
  const user = await db.user.create({
    data: { email: slug + "@example.test", passwordHash: "unused", emailVerifiedAt: new Date() },
  });
  await db.notificationPreference.create({
    data: {
      userId: user.id,
      festivalId: slug + ":2027",
      eventType: "FESTIVAL_DATE_MOVED",
      channel: "EMAIL",
      frequency: "IMMEDIATE",
    },
  });
  const reenabledUser = await db.user.create({
    data: { email: slug + "-reenabled@example.test", emailVerifiedAt: new Date() },
  });
  const disabledPreference = await db.notificationPreference.create({
    data: {
      userId: reenabledUser.id,
      festivalId: slug + ":2027",
      eventType: "FESTIVAL_DATE_MOVED",
      channel: "EMAIL",
      enabled: false,
    },
  });
  let lateUser;
  try {
    // The first start and end dates are two changes, but one notification event.
    const { festivals } = await readCatalog({ database: db });
    const festival = festivals.find((item) => item.slug === slug);
    const observedAt = new Date().toISOString();
    const result = evaluateCandidate(
      festival,
      proposedCandidate({ festivalSlug: slug, url: page, editionYear: 2027 }, observedAt, {
        startDate: "2027-07-07",
        endDate: "2027-07-10",
      }),
    );
    assert.equal(result.changes.length, 2, "fixture must produce two date changes");
    const notificationEvents = notificationEventsForChanges(festival, result.changes, observedAt);
    const { id: attemptId } = await stageCandidate(db, result, { sourceCommit: slug });
    await publishStaged(db, { attemptId, result, sourceCommit: slug, notificationEvents });
    const publication = await db.catalogPublication.findFirstOrThrow({
      where: { festivalSlug: slug, source: "INGESTION" },
    });
    const outbox = await db.ingestionNotificationOutbox.findMany({
      where: { publicationId: publication.id },
    });
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].event.message, "festival dates announced: 2027-07-07 to 2027-07-10");
    assert.equal(outbox[0].event.payload.change.field, "startDate", "first change payload wins");
    assert.equal(outbox[0].deliveredAt, null);
    assert.ok(disabledPreference.createdAt < outbox[0].createdAt);
    await db.notificationPreference.update({
      where: { id: disabledPreference.id },
      data: { enabled: true },
    });
    lateUser = await db.user.create({
      data: { email: slug + "-late@example.test", emailVerifiedAt: new Date() },
    });
    const latePreference = await db.notificationPreference.create({
      data: {
        userId: lateUser.id,
        festivalId: slug + ":2027",
        eventType: "FESTIVAL_DATE_MOVED",
        channel: "EMAIL",
        frequency: "IMMEDIATE",
      },
    });
    assert.ok(latePreference.createdAt > outbox[0].createdAt, "follow occurs after publication");
    assert.equal(
      await db.notificationEvent.count({ where: { dedupeKey: outbox[0].dedupeKey } }),
      0,
    );
    await assert.rejects(
      drainIngestionNotificationOutbox(db, {
        afterRecord: async () => {
          throw new Error("simulated post-record crash");
        },
      }),
      /simulated post-record crash/,
    );
    assert.equal(
      await db.notificationEvent.count({ where: { dedupeKey: outbox[0].dedupeKey } }),
      0,
    );
    assert.equal(await db.notificationDelivery.count({ where: { userId: user.id } }), 0);
    assert.equal(
      (await db.ingestionNotificationOutbox.findUniqueOrThrow({ where: { id: outbox[0].id } }))
        .deliveredAt,
      null,
    );
    const recovered = spawnSync(
      process.execPath,
      ["scripts/drain-ingestion-notifications.mjs", "--db-due"],
      {
        encoding: "utf8",
        env: process.env,
      },
    );
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout), {
      delivered: 1,
      importEvents: { delivered: 0, failed: 0 },
    });
    assert.equal(await drainIngestionNotificationOutbox(db), 0);
    const recorded = await db.notificationEvent.findMany({
      where: { dedupeKey: outbox[0].dedupeKey },
    });
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].payload.change.field, "startDate");
    assert.equal(await db.notificationDelivery.count({ where: { userId: user.id } }), 1);
    assert.equal(
      await db.notificationDelivery.count({ where: { userId: lateUser.id } }),
      0,
      "a delayed outbox drain must not notify someone who followed after publication",
    );
    assert.equal(
      await db.notificationDelivery.count({ where: { userId: reenabledUser.id } }),
      0,
      "a delayed outbox drain must not notify a preference re-enabled after publication",
    );
    assert.ok(
      (await db.ingestionNotificationOutbox.findUniqueOrThrow({ where: { id: outbox[0].id } }))
        .deliveredAt,
    );
  } finally {
    await db.user.delete({ where: { id: reenabledUser.id } });
    if (lateUser) await db.user.delete({ where: { id: lateUser.id } });
    await db.notificationDelivery.deleteMany({ where: { userId: user.id } });
    await db.notificationPreference.deleteMany({ where: { userId: user.id } });
    await db.user.delete({ where: { id: user.id } });
  }
});
