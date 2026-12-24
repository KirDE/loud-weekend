import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const hour = 60 * 60 * 1000;

test("a missing or late database backup is unhealthy within two hours after it was due", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "festival-backup-health-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateFile = path.join(directory, "state.json");
  process.env.DATABASE_BACKUP_STATE_FILE = stateFile;
  const { GET } = await import("../app/api/health/database-backup/route.ts");
  const missing = await GET();
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { status: "missing" });

  for (const [age, httpStatus, status] of [
    [25 * hour, 200, "ok"],
    [27 * hour, 503, "stale"],
  ]) {
    const takenAt = new Date(Date.now() - age).toISOString();
    await writeFile(stateFile, JSON.stringify({ takenAt }));
    const response = await GET();
    assert.equal(response.status, httpStatus);
    const { ageSeconds, ...body } = await response.json();
    assert.deepEqual(body, { status, takenAt });
    assert.ok(Math.abs(ageSeconds - age / 1000) <= 2);
  }
  for (const invalid of ["", "null", "{}", '{"takenAt":"yesterday"}']) {
    await writeFile(stateFile, invalid);
    assert.equal((await GET()).status, 503, invalid);
  }
});
