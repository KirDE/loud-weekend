// test-suite: due-worker
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { load } from "cheerio";
import { db } from "../lib/db.ts";
import { claimNextDueSource, claimRefreshRecipeLease } from "../lib/ingestion/lease.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { collectionFailureAction, executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { readRecipeImportEvent } from "../lib/ingestion/recipes/import-event.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import {
  archiveFixtureBinding,
  archiveFixtureBodies,
  archiveFixtureRecipe,
} from "./support/recipe-archive-watch.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const body = await readFile(archiveFixtureBodies("home"), "utf8");
const hour = 3_600_000;

/** One source with a selected archive recipe. The callers use times before every other due source. */
async function dueSource(t: TestContext, nextRunAt: Date) {
  // The archive reader scans the host name for years, so it must not contain digits.
  const slug = "due-queue-" + randomUUID().replace(/\d/g, (digit) => "ghijklmnop"[Number(digit)]);
  const url = `https://${slug}.example.test/`;
  const actor = await db.user.create({ data: { email: `${slug}@example.test`, role: "ADMIN" } });
  const { id: festivalId } = await db.festival.create({
    data: {
      slug,
      name: "Queue fixture",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      officialUrl: url,
    },
  });
  const { id: editionId } = await db.festivalEdition.create({
    data: {
      festivalId,
      year: 2027,
      status: "TBA",
      completeness: "TBA",
      recordState: "CURRENT",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date(0),
    },
  });
  const { id: sourceId } = await db.festivalSource.create({
    data: {
      festivalId,
      festivalSlug: slug,
      editionId,
      editionYear: 2027,
      url,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      enabled: true,
      configurationBackfilledAt: new Date(),
      nextRunAt,
    },
  });
  t.after(async () => {
    // Recipe drafts are immutable, so the source stays disabled in the disposable database.
    await db.festivalSource.update({ where: { id: sourceId }, data: { enabled: false } });
    // Later suites share this database and its capture quota.
    await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId } } });
  });
  const binding = archiveFixtureBinding(new URL(url).origin);
  const scope = { sourceId, editionId, actorId: actor.id };
  await registerRecipeDraft(db, scope, binding, archiveFixtureRecipe);
  await db.importerRecipeActivation.create({ data: { sourceId, revision: 1, generation: 1 } });
  return sourceId;
}

const page = async (url: string) =>
  Object.defineProperty(new Response(body, { headers: { "content-type": "text/html" } }), "url", {
    value: url,
  });

/** The failing source is due first. Both ticks claim whatever the scheduler would claim. */
async function queue(t: TestContext) {
  const failing = await dueSource(t, new Date(0));
  const healthy = await dueSource(t, new Date(1_000));
  const tick = async (request: () => typeof page = () => page) => {
    const claim = await claimNextDueSource(db, {
      owner: randomUUID(),
      now: new Date(),
      ttlMs: 120_000,
    });
    assert(claim?.kind === "recipe");
    const outcome = await executeDueRecipe(
      db,
      claim,
      { trigger: "SCHEDULE", sourceCommit: "1".repeat(40) },
      request,
    ).catch((error: Error) => error.message);
    return { sourceId: claim.pin.sourceId, outcome };
  };
  const healthyRunsNext = async () =>
    assert.deepEqual(await tick(), { sourceId: healthy, outcome: { status: "unchanged" } });
  const state = () => db.festivalSource.findUniqueOrThrow({ where: { id: failing } });
  return { failing, tick, healthyRunsNext, state };
}

/** What the audit keeps about the failed checks of one source. */
const failureCauses = async (sourceId: string) => {
  const audits = await db.adminAuditEntry.findMany({
    where: { resourceKey: sourceId, action: collectionFailureAction },
  });
  return audits.map(({ metadata }) => metadata);
};

test("a source with an unexpected error backs off and the next due source runs", async (t) => {
  const { failing, tick, healthyRunsNext, state } = await queue(t);
  const began = Date.now();
  const failed = await tick(() => {
    throw Object.assign(new TypeError("unexpected importer error"), { code: "ERR_FIXTURE" });
  });
  assert.deepEqual(failed, { sourceId: failing, outcome: "unexpected importer error" });
  await healthyRunsNext();
  const pin = await db.recipeAttemptPin.findFirstOrThrow({ where: { sourceId: failing } });
  // The message can quote an address or page text, so the entry never contains it.
  assert.deepEqual(await failureCauses(failing), [
    {
      attemptPinId: pin.id,
      generation: 1,
      revision: 1,
      outcome: "post_attempt_error",
      error: { name: "TypeError", code: "ERR_FIXTURE" },
    },
  ]);

  const after = await state();
  assert.equal(after.lastError, "post_attempt_error");
  assert.equal(after.consecutiveFailures, 1);
  assert.equal(after.lastSuccessAt, null);
  assert.equal(after.leaseOwner, null);
  assert(after.nextRunAt && after.nextRunAt.getTime() >= began + hour);
});

test("a failed admin refresh keeps its step and queues no import event", async (t) => {
  const sourceId = await dueSource(t, new Date(0));
  // A typed failure of a scheduled check queues a notice when it is the third in a row.
  const { editionId } = await db.festivalSource.update({
    where: { id: sourceId },
    data: { consecutiveFailures: 2, failureStartedAt: new Date() },
  });
  const now = new Date();
  const claim = await db.$transaction((tx) =>
    claimRefreshRecipeLease(tx, {
      sourceId,
      editionId: editionId!,
      revision: 1,
      generation: 1,
      owner: randomUUID(),
      now,
      ttlMs: 120_000,
    }),
  );
  assert(claim);
  const input = { trigger: "MANUAL" as const, sourceCommit: "1".repeat(40) };
  assert.deepEqual(
    await executeDueRecipe(db, claim, input, () => async () => new Response("", { status: 404 })),
    { status: "failed", reason: "fetch_error" },
  );
  assert.deepEqual(await failureCauses(sourceId), [
    {
      attemptPinId: claim.pin.attemptId,
      generation: 1,
      revision: 1,
      outcome: "fetch_error",
      failures: [{ stepId: "homepage", reason: "http", status: 404 }],
    },
  ]);
  assert.equal(await readRecipeImportEvent(db, claim.pin.attemptId), null);
  const after = await db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } });
  assert.equal(after.consecutiveFailures, 3);
  assert.equal(after.nextRunAt!.getTime() - after.lastAttemptAt!.getTime(), 24 * hour);
});

test("a page the host parser cannot process is a parser error of its own source", async (t) => {
  const { failing, tick, healthyRunsNext, state } = await queue(t);
  const began = Date.now();
  const cheerio = Object.getPrototypeOf(load("").prototype);
  const clone = t.mock.method(cheerio, "clone", () => {
    throw new RangeError("host parser limit");
  });
  const failed = await tick();
  assert(clone.mock.callCount() > 0);
  clone.mock.restore();
  await healthyRunsNext();

  assert.deepEqual(failed, {
    sourceId: failing,
    outcome: { status: "failed", reason: "parser_error" },
  });
  const after = await state();
  assert.equal(after.lastError, "parser_error");
  assert.equal(after.consecutiveFailures, 1);
  assert(after.nextRunAt && after.nextRunAt.getTime() >= began + hour);
  const audit = await db.adminAuditEntry.findFirstOrThrow({
    where: { resourceKey: failing, action: collectionFailureAction },
  });
  const { failures } = audit.metadata as { failures: unknown };
  assert.deepEqual(failures, [{ reason: "unprocessablePage" }]);
});
