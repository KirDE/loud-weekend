import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("source monitor has no file fallback or raw source error output", async () => {
  const script = await readFile("scripts/check-festival-sources.mjs", "utf8");
  assert.match(script, /listConfiguredSources\(databaseOf\(db\)\)/);
  assert.doesNotMatch(script, /data\/festivals|data\/festival-sources|officialUrl/);
  assert.doesNotMatch(script, /error\.message|source\.url\}/);
  const result = spawnSync(process.execPath, ["scripts/check-festival-sources.mjs"], {
    env: { ...process.env, DATABASE_URL: "" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Database-backed source monitor unavailable/);
});
