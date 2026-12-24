import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const runner = path.resolve("scripts/deploy/run-collection-job.sh");
const previousReport = '{"status":"OK","checked":1,"reviewRequired":0}\n';
const okReport = '{"status":"OK","checked":2,"reviewRequired":0}\n';
const reviewReport = '{"status":"REVIEW_REQUIRED","checked":2,"reviewRequired":1}\n';

async function runMonitor(t, { report, exitCode }) {
  const root = await mkdtemp(path.join(tmpdir(), "source-monitor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, "shared/collection-jobs/source-monitor");
  const runtime = path.join(root, "current/.runtime");
  await mkdir(output, { recursive: true });
  await mkdir(runtime, { recursive: true });
  await writeFile(path.join(output, "latest.json"), previousReport);
  await writeFile(
    path.join(runtime, "node"),
    `#!/usr/bin/env bash\nprintf '%s' '${report}'\nexit ${exitCode}\n`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", [runner, "source-monitor"], {
    encoding: "utf8",
    env: { ...process.env, APP_ROOT: root },
  });
  return { result, latest: await readFile(path.join(output, "latest.json"), "utf8") };
}

for (const [name, report, exitCode, expected] of [
  ["publishes a healthy report", okReport, 0, okReport],
  ["publishes a report that needs review and still fails", reviewReport, 1, reviewReport],
  ["keeps the last report when the monitor fails without one", "", 1, previousReport],
])
  test(`source monitor job ${name}`, async (t) => {
    const { result, latest } = await runMonitor(t, { report, exitCode });
    assert.equal(result.status, exitCode, result.stderr);
    assert.equal(latest, expected);
  });
