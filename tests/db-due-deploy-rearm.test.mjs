import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, chmod, readFile, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
const installer = (await readFile("scripts/deploy/install-release.sh", "utf8")).replaceAll(
    "\r\n",
    "\n",
  ),
  sha = "a".repeat(40),
  scheduler = "festival-radar-db-due-scheduler.service",
  tick = "festival-radar-db-due@tick.service";
function section(start, end) {
  const a = installer.indexOf(start),
    b = installer.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return installer.slice(a, b);
}
const snapshot = section(
  "scheduler_state=/var/lib/festival-radar-scheduler",
  'install -o root -g root -m 0600 "$env_source"',
);
const rearm = section(
  '\nif [[ "$db_due_timer_was_armed" == true ]]; then',
  "\ndb_due_assets_armed=false",
);
async function fixture({
  armed = true,
  enabled,
  active,
  healthSha = sha,
  failEnable = false,
  oldFailures = false,
  newFailure = false,
} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "due-rearm-")),
    root = path.join(dir, "root"),
    release = path.join(root, "releases", sha),
    state = path.join(dir, "state");
  await mkdir(release, { recursive: true });
  await mkdir(state, { mode: 0o755 });
  await chmod(state, 0o755);
  await symlink(release, path.join(root, "current"));
  await writeFile(path.join(release, "DEPLOYED_COMMIT"), sha);
  await mkdir(path.join(release, ".runtime"));
  await symlink(process.execPath, path.join(release, ".runtime/node"));
  await writeFile(path.join(dir, "timer"), "timer");
  await writeFile(path.join(dir, "enabled"), enabled ?? (armed ? "enabled" : "disabled"));
  await writeFile(path.join(dir, "active"), active ?? (armed ? "active" : "inactive"));
  for (const unit of [scheduler, tick]) {
    await writeFile(path.join(dir, unit), oldFailures ? "failed" : "inactive");
  }
  const stub = String.raw`
systemctl(){
  printf '%s\n' "$*" >> "$CHECK_DIR/calls"
  case "$1" in
    is-enabled) cat "$CHECK_DIR/enabled";;
    is-active)
      if [[ "$2" == *db-due.timer ]]; then
        cat "$CHECK_DIR/active"
      else
        cat "$CHECK_DIR/$2"
      fi;;
    stop) return 0;; # Stopping the old units does not clear recorded failures.
    reset-failed) printf inactive > "$CHECK_DIR/$2";;
    enable)
      printf enabled > "$CHECK_DIR/enabled"
      printf active > "$CHECK_DIR/active"
      [[ "$FAIL_ENABLE" == false ]];;
    disable)
      printf disabled > "$CHECK_DIR/enabled"
      printf inactive > "$CHECK_DIR/active";;
  esac
}
curl(){
  printf '%s\n' "read deployment health" >> "$CHECK_DIR/calls"
  printf '{"status":"ok","database":"ok","catalog":"database","commit":"%s"}' "$HEALTH_SHA"
}`;
  const pre = snapshot
    .replace(
      "scheduler_state=/var/lib/festival-radar-scheduler",
      'scheduler_state="$CHECK_DIR/state"',
    )
    .replaceAll("/etc/systemd/system/festival-radar-db-due.timer", '"$CHECK_DIR/timer"')
    .replaceAll("0:755", '$(stat -c %u "$CHECK_DIR/state"):755');
  const installNewUnits = String.raw`
printf '%s\n' "load new units" >> "$CHECK_DIR/calls"
if [[ "$NEW_FAILURE" == true ]]; then
  printf failed > "$CHECK_DIR/festival-radar-db-due@tick.service"
fi`;
  const post =
    'service=festival-radar; app_root="$(cd "$CHECK_DIR/root" && pwd -P)"; release="$app_root/releases/' +
    sha +
    '"; commit="' +
    sha +
    '"; port=3100;\n' +
    rearm;
  const result = spawnSync(
    "bash",
    ["-c", ["set -euo pipefail", stub, pre, installNewUnits, post].join("\n")],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        CHECK_DIR: dir.replaceAll(path.sep, "/"),
        HEALTH_SHA: healthSha,
        FAIL_ENABLE: String(failEnable),
        NEW_FAILURE: String(newFailure),
      },
    },
  );
  return {
    dir,
    result,
    log: await readFile(path.join(dir, "calls"), "utf8").catch(() => ""),
    active: await readFile(path.join(dir, "active"), "utf8"),
  };
}
test("previously armed ingestion timer rearms only after exact database-backed release health", async () => {
  const h = await fixture();
  try {
    assert.equal(h.result.status, 0, h.result.stderr + h.log);
    assert.match(h.log, /enable --now festival-radar-db-due.timer/);
    assert.doesNotMatch(h.log, /reset-failed/);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});
test("deployment clears only old failed DB scheduler units before loading and rearming the release", async () => {
  const h = await fixture({ oldFailures: true });
  try {
    assert.equal(h.result.status, 0, h.result.stderr + h.log);
    const calls = h.log.split(/\r?\n/);
    const stop = calls.indexOf(`stop ${scheduler} ${tick}`);
    const load = calls.indexOf("load new units");
    assert.ok(stop >= 0 && load > stop, h.log);
    assert.deepEqual(
      calls.slice(stop + 1, load).filter((call) => call.startsWith("reset-failed ")),
      [`reset-failed ${scheduler}`, `reset-failed ${tick}`],
    );
    assert.ok(calls.indexOf("read deployment health") > load, h.log);
    assert.ok(
      calls.indexOf("enable --now festival-radar-db-due.timer") >
        calls.indexOf("read deployment health"),
      h.log,
    );
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});
test("deployment refuses to rearm on a new unit failure after the old state was cleared", async () => {
  const h = await fixture({ oldFailures: true, newFailure: true });
  try {
    assert.equal(h.result.status, 6);
    assert.match(h.result.stderr, /DB-due rearm state ambiguous/);
    assert.doesNotMatch(h.log.split("load new units")[1], /reset-failed|enable --now/);
    assert.equal(h.active, "inactive");
    assert.equal(await readFile(path.join(h.dir, tick), "utf8"), "failed");
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});
test("deployment preserves an operator pause with recorded service failures", async () => {
  const h = await fixture({ armed: false, oldFailures: true });
  try {
    assert.equal(h.result.status, 0, h.result.stderr);
    assert.doesNotMatch(h.log, /reset-failed|enable --now/);
    assert.equal(h.active, "inactive");
    assert.equal(await readFile(path.join(h.dir, scheduler), "utf8"), "failed");
    assert.equal(await readFile(path.join(h.dir, tick), "utf8"), "failed");
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});
test("ambiguous current timer states refuse deployment", async () => {
  for (const values of [
    { enabled: "enabled", active: "inactive" },
    { enabled: "disabled", active: "active" },
    { enabled: "unknown", active: "failed" },
  ]) {
    const h = await fixture(values);
    try {
      assert.equal(h.result.status, 6);
      assert.doesNotMatch(h.log, /enable --now/);
    } finally {
      await rm(h.dir, { recursive: true, force: true });
    }
  }
});
test("wrong release health and partial activation never leave fetching armed", async () => {
  for (const [values, message] of [
    [{ healthSha: "b".repeat(40) }, /DB-due exact-SHA health failed/],
    [{ failEnable: true }, /DB-due timer rearm failed/],
  ]) {
    const h = await fixture(values);
    try {
      assert.equal(h.result.status, 6);
      assert.match(h.result.stderr, message);
      assert.equal(h.active, "inactive");
    } finally {
      await rm(h.dir, { recursive: true, force: true });
    }
  }
});
