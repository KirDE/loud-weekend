import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("a failed manual ingest names its stage and no other worker output", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "db-due-ingest-"));
  try {
    const sha = "a".repeat(40);
    const root = path.join(dir, "root");
    const release = path.join(root, "releases", sha);
    const bin = path.join(dir, "bin");
    const audit = path.join(dir, "audit");
    const unit = path.join(dir, "unit");
    const lock = path.join(root, "shared/ingestion/source-fetch.lock");
    for (const folder of [bin, path.dirname(lock), release + "/.runtime", release + "/scripts"])
      await mkdir(folder, { recursive: true });
    await symlink(release, path.join(root, "current"));
    await writeFile(path.join(release, "DEPLOYED_COMMIT"), sha);
    await writeFile(path.join(release, "scripts/report-db-due-health.mjs"), "");
    await writeFile(unit, "[Service]");
    await writeFile(lock, "");
    await chmod(lock, 0o640);
    // The worker of the release fails after it wrote these diagnostics.
    const executable = (file, text) => writeFile(file, "#!/bin/bash\n" + text, { mode: 0o755 });
    await executable(release + "/.runtime/node", 'printf "%s\\n" "$TEST_STDERR" >&2; exit 1\n');
    await executable(bin + "/id", "echo 0\n");

    const [starter, runner] = await Promise.all(
      ["start-db-due", "run-db-due-operation.sh"].map(async (name) => {
        const file = path.join(dir, name);
        const source = await readFile("scripts/deploy/" + name, "utf8");
        const mapped = source
          .replaceAll("/opt/festival-radar", root)
          .replaceAll("/run/festival-radar-activation.lock", path.join(dir, "activation.lock"))
          .replaceAll("/run/festival-radar-db-due", audit)
          .replaceAll("/etc/systemd/system/festival-radar-db-due@.service", unit)
          .replaceAll("%U:%a", "%u:%a")
          .replaceAll("www-data:640", process.getuid() + ":640")
          .replaceAll("0:700", process.getuid() + ":700")
          .replaceAll("0:600", process.getuid() + ":600");
        await writeFile(file, mapped, { mode: 0o755 });
        return file;
      }),
    );
    // The real unit appends the standard output of the runner to the audit and drops its errors.
    await executable(
      bin + "/systemctl",
      `[[ "$*" == "start festival-radar-db-due@ingest.service" ]] || exit 9
"${runner}" ingest ${sha} >> "${audit}/ingest.audit" 2>/dev/null\n`,
    );
    const ingest = (stderr) =>
      spawnSync("bash", [starter, sha, "ingest"], {
        encoding: "utf8",
        env: { ...process.env, PATH: bin + ":" + process.env.PATH, TEST_STDERR: stderr },
      });

    for (const [stderr, report] of [
      ["private details\ndb_due_failure_stage=fetch", "DB_DUE_FAILURE_STAGE fetch\n"],
      ["db_due_failure_stage=source_setup", "DB_DUE_FAILURE_STAGE source_setup\n"],
      ["db_due_failure_stage=private", ""],
      ["private details", ""],
    ]) {
      const result = ingest(stderr);
      assert.equal(result.status, 6);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "DB due operation failed\n" + report);
      assert.deepEqual(await readdir(audit), []);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
