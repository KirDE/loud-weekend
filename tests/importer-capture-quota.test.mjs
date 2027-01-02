import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  CAPTURE_QUOTA_BYTES,
  MAX_SEQUENCE_PAGES,
  PROGRAM_INPUT_BYTES,
  SOURCE_CAPTURE_BYTES,
  SOURCE_CONTROL_RESERVE_BYTES,
} from "../lib/ingestion/program-budgets.ts";
import { MAX_SERIALIZED_RESULT_BYTES } from "../lib/ingestion/recipe-program/protocol.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { databases } from "../lib/database.ts";
import { bridges } from "../lib/transaction-bridge.ts";
import { storedRows } from "./support/stored-rows.mjs";
import { linkedLineupProgram } from "./support/linked-lineup-program.ts";

const url = "https://festival.example.test/lineup";
const binding = {
  version: 1,
  bindingId: "quota-fixture",
  revision: 1,
  editionYear: 2027,
  origin: new URL(url).origin,
  entryPath: "/lineup",
  documentPaths: ["/lineup"],
};
const recipe = linkedLineupProgram("fixture", {
  scope: "main",
  heading: "h1",
  date: "time",
  continuation: "p",
});
const MiB = 1024 * 1024;
const hour = 3600_000;

test("source headroom covers the full repair lifecycle and a separate worker capture", () => {
  const full = PROGRAM_INPUT_BYTES + MAX_SEQUENCE_PAGES * 32 * 1024;
  assert.equal(PROGRAM_INPUT_BYTES, 50 * MiB);
  assert.equal(CAPTURE_QUOTA_BYTES, 256 * MiB);
  assert(3 * full + 2 * MAX_SERIALIZED_RESULT_BYTES <= SOURCE_CAPTURE_BYTES);
  assert(full <= SOURCE_CONTROL_RESERVE_BYTES);
  assert(SOURCE_CAPTURE_BYTES + full + MAX_SERIALIZED_RESULT_BYTES <= CAPTURE_QUOTA_BYTES);
  assert(SOURCE_CAPTURE_BYTES + SOURCE_CONTROL_RESERVE_BYTES < CAPTURE_QUOTA_BYTES);
});

// Run acquisition, the program and the storage rejection with a disposable in-memory database double.
function fixture({ usage, stale = false, early = false, admin = false }) {
  const updatedAt = new Date(Date.now() - 1000);
  const lease = { id: "fixture", owner: randomUUID(), updatedAt };
  const pin = {
    sourceId: lease.id,
    attemptId: randomUUID(),
    revision: 1,
    generation: 1,
    program: {
      programSha256: sha256Text(recipe.source),
      authority: {
        festivalSlug: "fixture",
        sourceUrl: url,
        editionYear: 2027,
        allowedFields: ["lineup"],
        artistPathPrefix: "/acts/",
        continuationText: "More to come",
      },
    },
  };
  const originalNextRunAt = new Date(Date.now() + 8 * hour).toISOString();
  const requestId = randomUUID();
  const receipt = {
    sourceId: pin.sourceId,
    attemptId: pin.attemptId,
    revision: 1,
    generation: 1,
    editionId: "edition",
    requestId,
    status: "running",
    originalNextRunAt,
    claimedAt: updatedAt.toISOString(),
    intentSha256: "a".repeat(64),
  };
  const claim = {
    lease,
    pin,
    ...(early && { earlyRequestId: requestId }),
    ...(admin && { adminRefresh: { nextRunAt: new Date(originalNextRunAt) } }),
  };
  const writes = [];
  const source = {
    url,
    editionYear: 2027,
    editionId: "edition",
    festivalId: "festival",
    leaseExpiresAt: new Date(Date.now() + hour),
    edition: { year: 2027, recordState: "CURRENT", festivalId: "festival" },
    fetchUrl: null,
    followLinkPattern: null,
    requestHeaders: null,
  };
  const db = {
    importerRecipeCaptureRun: { findUnique: async () => null },
    operationalState: {
      findUnique: async () => ({ payload: receipt }),
      upsert: async ({ create }) => writes.push(create.payload),
      update: async ({ data }) => writes.push(data.payload),
    },
    $transaction: async (run) => run(db),
    $executeRaw: async () => 1,
    $queryRaw: async (query, ...values) => {
      const sql = query.join(" ");
      if (sql.includes('UPDATE "FestivalSource"')) {
        if (sql.includes('"nextRunAt"')) {
          assert(values.includes(lease.owner));
          return stale ? [] : [{ id: lease.id }];
        }
        return [];
      }
      return [{ claimedAt: updatedAt, generation: 1, active: true }];
    },
  };
  const draft = { binding, recipe, revision: 1, editionId: "edition" };
  const stored = {
    ImporterRecipeDraft: [draft],
    FestivalSource: [source],
    FestivalEdition: [{ id: "edition" }],
    ImporterRecipeActivation: [{ sourceId: lease.id }],
    RecipeAttemptPin: [{ claimedAt: updatedAt, generation: 1, catalogueContext: null }],
    ImporterRecipeCaptureRun: {
      create: async () => assert.fail("quota refusal must precede the capture insert"),
    },
  };
  // The quota query is the only one that names the source.
  const raw = (values) => {
    if (!values.includes(lease.id))
      return Object.assign([{ now: new Date() }], { affectedRows: 1 });
    if (usage instanceof Error) throw usage;
    return [usage];
  };
  const database = storedRows(stored, raw);
  databases.set(db, database);
  bridges.set(db, Promise.resolve(database));
  const run = () =>
    executeDueRecipe(
      db,
      claim,
      { trigger: "SCHEDULE", sourceCommit: "fixture" },
      () => async () => new Response("<main></main>", { headers: { "content-type": "text/html" } }),
    );
  return { run, writes, originalNextRunAt };
}

const globalFull = { charged: BigInt(CAPTURE_QUOTA_BYTES), sourceCharged: 0n };
const sourceFull = {
  charged: BigInt(SOURCE_CAPTURE_BYTES),
  sourceCharged: BigInt(SOURCE_CAPTURE_BYTES),
};

test("either storage limit defers the exact worker and fences manual retries", async () => {
  for (const usage of [globalFull, sourceFull]) {
    const { run, writes } = fixture({ usage, admin: usage === globalFull });
    const start = Date.now();
    assert.deepEqual(await run(), { status: "deferred", reason: "captureQuota" });
    assert.equal(writes.length, 1);
    const retry = Date.parse(writes[0].retryAt);
    assert(retry >= start + hour && retry <= Date.now() + hour);
  }
});

test("quota refusal during early observation never advances the regular slot", async () => {
  const { run, writes, originalNextRunAt } = fixture({ usage: sourceFull, early: true });
  assert.deepEqual(await run(), { status: "deferred", reason: "captureQuota" });
  assert.equal(writes[0].status, "deferred");
  assert.equal(writes[0].reason, "captureQuota");
  assert.equal(writes[0].retryAt, originalNextRunAt);
  assert.deepEqual(writes[1], { retryAt: originalNextRunAt });
});

test("a stale claim or an unrelated database fault cannot record a quota deferral", async () => {
  for (const [options, error] of [
    [{ usage: globalFull, stale: true }, /lost its lease/],
    [{ usage: new Error("Recipe capture storage quota exceeded") }, /storage quota exceeded/],
  ]) {
    const { run, writes } = fixture(options);
    await assert.rejects(run(), error);
    assert.deepEqual(writes, []);
  }
});
