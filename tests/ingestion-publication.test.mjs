import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

test("the importer refuses to run without a database or outside the due publication mode", async () => {
  const url = "postgresql://user:pass@127.0.0.1:1/integration_unused";
  const calls = [
    [["--db-due", "--publish"], ""],
    [["--db-due"], url],
    [["--publish"], url],
    [["--fixture=page.html"], url],
  ].map(([args, DATABASE_URL]) =>
    assert.rejects(
      promisify(execFile)(process.execPath, ["scripts/ingest-festivals.mjs", ...args], {
        env: { ...process.env, DATABASE_URL },
      }),
      { stderr: /The importer requires DATABASE_URL, --db-due and --publish/ },
    ),
  );
  await Promise.all(calls);
});
