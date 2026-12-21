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
import { CaptureQuotaError } from "../lib/ingestion/recipes/capture-store.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  organizerFixtureBinding as binding,
  organizerTermsHtml,
  organizerFixtureRecipe as recipe,
  organizerTermsUrl as url,
} from "./support/recipe-organizer.ts";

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

// Run acquisition, validation and the storage rejection with a disposable in-memory database double.
function fixture({ usage, stale = false, early = false, admin = false }) {
  const updatedAt = new Date(Date.now() - 1000);
  const lease = { id: "fixture", owner: randomUUID(), updatedAt };
  const pin = { sourceId: lease.id, attemptId: randomUUID(), revision: 1, generation: 1 };
  const originalNextRunAt = new Date(Date.now() + 8 * hour).toISOString();
  const requestId = randomUUID();
  const receipt = {
    ...pin,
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
  const db = {
    importerRecipeDraft: {
      findUnique: async () => ({ binding, recipe, revision: 1, editionId: "edition" }),
    },
    festivalSource: {
      findUnique: async () => ({
        url,
        editionYear: 2027,
        editionId: "edition",
        festivalId: "festival",
        edition: { year: 2027, recordState: "CURRENT", festivalId: "festival" },
        fetchUrl: null,
        followLinkPattern: null,
        requestHeaders: null,
      }),
    },
    importerRecipeCaptureRun: {
      findUnique: async () => null,
      create: async () => assert.fail("quota refusal must precede the capture insert"),
    },
    operationalState: {
      findUnique: async () => ({ payload: receipt }),
      upsert: async ({ create }) => writes.push(create.payload),
      update: async ({ data }) => writes.push(data.payload),
    },
    $transaction: async (run) => run(db),
    $executeRaw: async () => 1,
    $queryRaw: async (query, ...values) => {
      const sql = query.join(" ");
      if (sql.includes("sourceCharged")) {
        assert(values.includes(lease.id));
        if (usage instanceof Error) throw usage;
        return [usage];
      }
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
  const run = () =>
    executeDueRecipe(
      db,
      claim,
      { trigger: "SCHEDULE", sourceCommit: "fixture" },
      () => async () =>
        new Response(organizerTermsHtml(), { headers: { "content-type": "text/html" } }),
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

test("quota refusal preserves a longer origin pause and its weekly recheck", async () => {
  for (const delay of [2 * hour, 10 * 24 * hour]) {
    const start = Date.now();
    const retryAt = start + delay;
    const usage = new CaptureQuotaError("source", [
      { stepId: "terms", reason: "originPaused", retryAt },
    ]);
    const { run, writes } = fixture({ usage });
    assert.deepEqual(await run(), { status: "deferred", reason: "captureQuota" });
    const retry = Date.parse(writes[0].retryAt);
    const week = 7 * 24 * hour;
    if (delay < week) assert.equal(retry, retryAt);
    else assert(retry >= start + week && retry <= Date.now() + week);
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
    [{ usage: { charged: 0n } }, /Missing recipe capture usage/],
  ]) {
    const { run, writes } = fixture(options);
    await assert.rejects(run(), error);
    assert.deepEqual(writes, []);
  }
});
