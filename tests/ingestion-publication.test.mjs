import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("the importer refuses to run without a database or outside the due publication mode", () => {
  const url = "postgresql://user:pass@127.0.0.1:1/integration_unused";
  for (const [args, DATABASE_URL] of [
    [["--db-due", "--publish"], ""],
    [["--db-due"], url],
    [["--publish"], url],
    [["--fixture=page.html"], url],
  ]) {
    const result = spawnSync(process.execPath, ["scripts/ingest-festivals.mjs", ...args], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /The importer requires DATABASE_URL, --db-due and --publish/);
  }
});
