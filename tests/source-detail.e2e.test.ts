// test-suite: due-worker
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { adminSnapshot } from "../lib/admin-store.ts";
import { db } from "../lib/db.ts";
import { claimNextDueSource } from "../lib/ingestion/lease.ts";
import { RECIPE_WORKER_LABEL } from "../lib/ingestion/recipes/capture-store.ts";
import {
  loadStoredRecipeDraft,
  recordRecipeSourceAuthority,
  registerRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { nativeProgramFailureAction } from "../lib/ingestion/recipes/program-repair-event.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";
import { listSourceHealth, readSourceDetail } from "../lib/ingestion/source-detail.ts";
import { createCheckedSource, linkedPagesRecipe } from "./support/checked-source.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const pageMarker = "Fixture page text";
const programMarker = "fixtureProgramMarker";
const page = `<h1>2027</h1><p class="artist">${pageMarker}</p><a id="tickets" href="/tickets">Tickets</a>`;
const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html" } });

async function fixture(t: TestContext) {
  const made = await createCheckedSource(db, `source-detail-${randomUUID()}`);
  const { sourceId, editionId, actorId } = made;
  t.after(async () => {
    // Drafts and audits are immutable, so the source stays disabled in the disposable database.
    await db.festivalSource.updateMany({ where: { editionId }, data: { enabled: false } });
    await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId } } });
  });
  /** The next check of the importer, with mocked pages. The source is always due first. */
  const check = async (request: (url: string) => Response) => {
    await db.festivalSource.update({ where: { id: sourceId }, data: { nextRunAt: new Date(0) } });
    const claim = await claimNextDueSource(db, {
      owner: randomUUID(),
      now: new Date(),
      ttlMs: 120_000,
    });
    if (claim?.kind !== "recipe") return claim?.reason;
    assert.equal(claim.pin.sourceId, sourceId);
    const input = { trigger: "SCHEDULE" as const, sourceCommit: "1".repeat(40) };
    return (await executeDueRecipe(db, claim, input, () => async (url) => request(url))).status;
  };
  /** The page must never show what the importer read, the stored program or an account. */
  const detail = async () => {
    const found = await readSourceDetail(db, sourceId);
    assert(found);
    const text = JSON.stringify(found);
    const { email } = await db.user.findUniqueOrThrow({ where: { id: actorId } });
    for (const secret of [pageMarker, programMarker, actorId, email!, "no matching approval"])
      assert(!text.includes(secret), secret);
    return found;
  };
  return { ...made, check, detail };
}

test("a check names the document that failed, and a later deferral keeps this cause", async (t) => {
  const { sourceId, origin, check, detail } = await fixture(t);
  const before = await detail();
  assert.deepEqual([before.state, before.action, before.checks], ["waiting", "wait", []]);

  await check((url) => (url.endsWith("/tickets") ? html("Not found", 404) : html(page)));
  const failed = await detail();
  assert.deepEqual([failed.state, failed.action], ["failing", "pageMoved"]);
  const [first] = failed.checks;
  assert.deepEqual([first.outcome, first.revision, first.candidateId], ["failed", 1, null]);
  assert.deepEqual(first.steps, [{ role: "tickets", reason: "http", status: 404, error: null }]);
  const capture = await db.importerRecipeCaptureRun.findFirstOrThrow({ where: { sourceId } });
  assert.deepEqual(first.capture, { id: capture.id, expiresAt: capture.expiresAt });

  // moveSource refuses a deprecated source and one with a fetch override.
  for (const data of [{ deprecatedAt: new Date() }, { fetchUrl: `${origin}/program` }]) {
    await db.festivalSource.update({ where: { id: sourceId }, data });
    assert.equal((await detail()).action, "replaceSource");
    const movable = { deprecatedAt: null, fetchUrl: null };
    await db.festivalSource.update({ where: { id: sourceId }, data: movable });
  }

  await db.importerRecipeOriginBudget.update({
    where: { origin },
    data: { retryAtMs: Date.now() + 3_600_000 },
  });
  assert.equal(await check(() => html(page)), "deferred");
  const deferred = await detail();
  assert.deepEqual([deferred.state, deferred.action], ["failing", "pageMoved"]);
  assert.deepEqual(
    deferred.checks.map(({ outcome, steps }) => [outcome, steps[0].reason]),
    [
      ["deferred", "originPaused"],
      ["failed", "http"],
    ],
  );

  // Without the earlier failure the same deferral is only a pause.
  await db.festivalSource.update({
    where: { id: sourceId },
    data: { consecutiveFailures: 0, failureStartedAt: null, lastError: null },
  });
  const paused = await detail();
  assert.deepEqual([paused.state, paused.action], ["paused", "wait"]);
  const listed = (await listSourceHealth(db)).find(({ id }) => id === sourceId);
  assert.equal(listed?.state, "paused");
});

test("a failure from before the current selection asks only for the next check", async (t) => {
  const { source, sourceId, editionId, binding, select, check, detail } = await fixture(t);
  await check((url) => (url.endsWith("/tickets") ? html("Not found", 404) : html(page)));
  assert.equal((await detail()).action, "pageMoved");

  const recipe = { ...linkedPagesRecipe, revision: 2 };
  const draft = { sourceId, editionId, revision: 2, binding: { ...binding, revision: 2 }, recipe };
  await db.importerRecipeDraft.create({ data: draft });
  await select(2, 1, 2, new Date());
  const repaired = await detail();
  assert.deepEqual(
    [repaired.state, repaired.action, repaired.recipe?.revision, repaired.checks[0].revision],
    ["failing", "wait", 2, 1],
  );

  // A failure of the selected revision counts again.
  await check((url) => (url.endsWith("/tickets") ? html("Not found", 404) : html(page)));
  const again = await detail();
  assert.deepEqual([again.checks[0].revision, again.action], [2, "pageMoved"]);

  // A refused claim stores no revision, so only its time shows that it is older.
  await db.festivalSource.update({ where: { id: sourceId }, data: { url: `${source.url}new` } });
  assert.equal(await check(() => html(page)), "selectionNotApplicable");
  assert.equal((await detail()).action, "compareRecipe");
  await select(3, 2, 2, new Date());
  assert.equal((await detail()).action, "wait");
});

test("a stored program shows its scope, a refused claim, its failure and the rollback target", async (t) => {
  const made = await fixture(t);
  const { sourceId, editionId, actorId, binding, select, check, detail } = made;
  const recipe = {
    version: 2,
    recipeId: "stored-program",
    revision: 2,
    engine: "quickjs-wasm-v1",
    source: `function parse() { return { ${programMarker}: true }; }`,
  };
  const { lineupPage: _lineupPage, ...rest } = binding;
  const direct = { ...rest, bindingId: "stored-program", revision: 2, documentPaths: ["/"] };
  await registerRecipeDraft(db, { sourceId, editionId, actorId }, direct, recipe);
  await select(2, 1, 2);

  assert.equal(await check(() => html(page)), "selectionNotApplicable");
  const refused = await detail();
  assert.deepEqual([refused.state, refused.action], ["failing", "compareRecipe"]);
  assert.deepEqual(refused.checks[0].steps[0].reason, "selectionNotApplicable");
  assert.deepEqual([refused.checks[0].outcome, refused.checks[0].revision], ["claimRefused", null]);
  assert.equal(refused.recipe?.stored?.authority, null);

  // What the worker stores when a selected program cannot read a page.
  const key = { sourceId, revision: 2 };
  const pinId = randomUUID();
  const at = new Date();
  await db.recipeAttemptPin.create({ data: { ...key, id: pinId, generation: 2, claimedAt: at } });
  const expiresAt = new Date(at.getTime() + 86_400_000);
  const { id: captureId } = await db.importerRecipeCaptureRun.create({
    data: {
      ...key,
      pinId,
      recordedBy: RECIPE_WORKER_LABEL,
      recordedAt: at,
      expiresAt,
      manifest: { programResult: { outcome: { primaryStatement: pageMarker } } },
      manifestSha256: "0".repeat(64),
      bodies: { create: { position: 0, body: Buffer.from(page) } },
    },
  });
  await db.recipeAttemptCost.create({
    data: {
      attemptPinId: pinId,
      finishedAt: at,
      outcome: "failed",
      reason: "executionFailed",
      requests: 1,
      responseBytes: page.length,
    },
  });
  await db.adminAuditEntry.create({
    data: {
      actorLabel: RECIPE_WORKER_LABEL,
      action: nativeProgramFailureAction,
      resourceKey: sourceId,
      createdAt: at,
      metadata: {
        attemptPinId: pinId,
        generation: 2,
        revision: 2,
        captureId,
        reason: "executionFailed",
      },
    },
  });
  const source = await db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } });
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(
    source,
    2,
    await loadStoredRecipeDraft(db, key),
  );
  const review = {
    version: 1,
    sourceSha256,
    pairSha256,
    legacyCommitSha: "1".repeat(40),
    inventoryEvidenceSha256: "2".repeat(64),
    transport: "directEntry",
    fields: ["lineup"],
    effects: ["publication"],
  };
  await recordRecipeSourceAuthority(db, { ...key, actorId, review });

  const failed = await detail();
  assert.deepEqual([failed.state, failed.action], ["failing", "repairProgram"]);
  assert.deepEqual(failed.checks[0].steps, [
    { role: null, reason: "executionFailed", status: null, error: null },
  ]);
  assert.deepEqual(failed.checks[0].capture, { id: captureId, expiresAt });
  assert.deepEqual(failed.recipe, {
    revision: 2,
    generation: 2,
    stored: {
      binding: { id: "stored-program", revision: 2 },
      recipe: { id: "stored-program", revision: 2 },
      engine: "quickjs-wasm-v1",
      documents: [{ role: "entry", address: "/" }],
      lineupPage: null,
      authority: { fields: ["lineup"], effects: ["publication"] },
    },
  });
  assert.equal(failed.rollbackRevision, 1);
  assert.deepEqual(
    failed.selections.map(({ before, after, reason }) => [before, after, reason]),
    [
      [1, 2, "Fixture selection 2"],
      [null, 1, "Fixture selection 1"],
    ],
  );
});

test("the list tells the sources of one festival apart and includes one without a recipe", async (t) => {
  const { source, sourceId, check } = await fixture(t);
  await check(() => html("", 403));
  const url = `${source.url}news`;
  const { id } = await db.festivalSource.create({ data: { ...source, url } });
  const { sourceHealth } = await adminSnapshot();
  const own = sourceHealth.filter(({ festivalSlug }) => festivalSlug === source.festivalSlug);
  assert.deepEqual(
    own.map((entry) => [entry.id, entry.editionYear, entry.url, entry.state, entry.lastError]),
    [
      [sourceId, 2027, source.url, "failing", "fetch_error"],
      [id, 2027, url, "notChecked", null],
    ],
  );
  assert.equal((await readSourceDetail(db, sourceId))?.action, "accessRefused");
  const unchecked = await readSourceDetail(db, id);
  assert.deepEqual([unchecked?.action, unchecked?.recipe], ["noRecipe", null]);
  assert.equal(await readSourceDetail(db, "unknown"), null);
});
