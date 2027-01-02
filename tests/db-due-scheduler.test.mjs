import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runTick } from "../scripts/db-due-tick.mjs";

const none = { failed: 0 };

test("bounded tick drains on idle and fetch failure; audits drain failure separately", async () => {
  for (const fetch of ["idle", "deferred", "ok", "failed", "oversized"]) {
    const calls = [];
    const counts = await runTick(async (operation) => {
      calls.push(operation);
      if (operation === "drain")
        return { delivered: 100, importEvents: none, festivalRequests: none, requestReplies: none };
      if (fetch === "failed") throw new Error("private");
      if (fetch === "deferred") return { status: "RECIPE_DEFERRED", attempted: 0, fetchErrors: 0 };
      return fetch === "idle"
        ? { status: "NO_DUE_SOURCES", attempted: 0 }
        : { status: "COMPLETED", attempted: fetch === "ok" ? 1 : 2, fetchErrors: 0 };
    });
    assert.deepEqual(calls, ["fetch", "drain"]);
    assert.equal(counts.idle, Number(["idle", "deferred"].includes(fetch)));
    assert.equal(counts.fetch_error, Number(["failed", "oversized"].includes(fetch)));
    assert.equal(counts.drain_ok, 1);
    assert.equal(counts.delivered, 100);
    assert.equal(counts.import_failed, 0);
    assert(!("import_settled" in counts));
  }
  const failed = await runTick(async (op) => {
    if (op === "fetch") return { status: "NO_DUE_SOURCES", attempted: 0 };
    return { delivered: 101, importEvents: none, festivalRequests: none, requestReplies: none };
  });
  assert.equal(failed.drain_error, 1);
  assert.equal(failed.idle, 1);
});

test("tick reports failed import events and the number per fixed settlement reason", async () => {
  const tick = (importEvents, festivalRequests = none, requestReplies = none) =>
    runTick(async (operation) =>
      operation === "drain"
        ? { delivered: 0, importEvents, festivalRequests, requestReplies }
        : { status: "NO_DUE_SOURCES", attempted: 0 },
    );
  const counts = await tick({
    delivered: 1,
    failed: 2,
    settled: { superseded: 3, attempt_missing: 1 },
  });
  assert.equal(counts.drain_ok, 1);
  assert.equal(counts.import_failed, 2);
  assert.equal(counts.import_settled, "superseded:3,attempt_missing:1");
  assert(!("request_failed" in counts));
  assert.equal((await tick({ failed: 0 }, { failed: 1 })).request_failed, 1);
  assert.equal((await tick({ failed: 0 }, { failed: "private" })).drain_error, 1);
  assert(!("reply_failed" in counts));
  assert.equal((await tick({ failed: 0 }, none, { failed: 2 })).reply_failed, 2);
  for (const invalid of [
    undefined,
    { failed: "private" },
    { failed: 11 },
    { failed: 0, settled: { private: 1 } },
    { failed: 0, settled: { superseded: "private" } },
  ]) {
    const rejected = await tick(invalid);
    assert.equal(rejected.drain_error, 1);
    assert(!("import_failed" in rejected));
    assert(!JSON.stringify(rejected).includes("private"));
  }
});

test("tick CLI runs from relative path and symlink; rejects overrides before touching DB", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "due-entrypoint-"));
  try {
    const link = path.join(dir, "tick.mjs");
    await symlink(path.resolve("scripts/db-due-tick.mjs"), link);
    for (const file of ["scripts/db-due-tick.mjs", link]) {
      const result = spawnSync(process.execPath, [file], {
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: "" },
      });
      assert.equal(result.status, 2, result.stderr);
      const rejected = spawnSync(process.execPath, [file, "--force"], {
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: "must-not-be-used" },
      });
      assert.equal(rejected.status, 2, rejected.stderr);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tick retains only one bounded collection failure label and still drains", async () => {
  for (const [stderr, expected] of [
    ["private details\ndb_due_failure_stage=fetch\n", "fetch"],
    ["db_due_failure_stage=extraction\n", "extraction"],
    ["db_due_failure_stage=capture_cleanup\n", "capture_cleanup"],
    ["db_due_failure_stage=claim\n", "claim"],
    ["db_due_failure_stage=source_setup\n", "source_setup"],
    ["db_due_failure_stage=fetch\ndb_due_failure_stage=extraction\n", undefined],
    ["db_due_failure_stage=fetch private", undefined],
    ["prefix db_due_failure_stage=fetch", undefined],
    ["x".repeat(65536) + "\ndb_due_failure_stage=fetch", undefined],
  ]) {
    const counts = await runTick(async (operation) => {
      if (operation === "drain")
        return { delivered: 1, importEvents: none, festivalRequests: none, requestReplies: none };
      throw Object.assign(new Error("not for audit"), { stderr });
    });
    assert.equal(counts.stage, expected);
    assert.equal(counts.fetch_error, 1);
    assert.equal(counts.delivered, 1);
    assert(!JSON.stringify(counts).includes("private"));
  }
});
