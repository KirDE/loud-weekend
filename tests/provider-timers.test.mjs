// test-suite: runtime
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
const helper = await readFile("scripts/deploy/provider-timers.sh", "utf8");
const jobs = ["playlists-db", "playlists-youtube", "artist-enrichment"];
const unitOf = (job) => `festival-radar-collection-${job}.timer`;
const everyJob = (value) => Object.fromEntries(jobs.map((job) => [job, value]));
const deployment = "pause_provider_timers\ninstall_provider_timers";
// A timer without a file in units/ is not installed.
const systemctl = `systemctl() {
  local unit="$ROOT/units/\${@: -1}"
  printf '%s\\n' "$*" >> "$ROOT/calls"
  if [[ "$*" == "$FAIL_CALL" ]]; then return 1; fi
  case "$1" in
    show) if [[ -f "$unit" ]]; then echo loaded; else echo not-found; fi ;;
    is-active) cat "$unit" 2>/dev/null || { echo inactive; return 4; } ;;
    enable) echo active > "$unit" ;;
    disable)
      if [[ -n "\${LATE_RUN:-}" ]]; then sleep 0.02; touch "$ROOT/stamps/stamp-\${unit##*/}"; fi
      echo inactive > "$unit" ;;
  esac
}`;
// markers: jobs that a failed deployment switched off. ranSince: those that ran after it.
async function run(action, options = {}) {
  const { timers = everyJob("active"), fail = "", markers = [], ranSince = [] } = options;
  const root = await mkdtemp(path.join(tmpdir(), "provider-timers-"));
  const put = async (file, minute, text = "") => {
    await writeFile(path.join(root, file), text);
    await utimes(path.join(root, file), minute * 60, minute * 60);
  };
  try {
    for (const directory of ["units", "state", "stamps"]) await mkdir(path.join(root, directory));
    for (const [job, active] of Object.entries(timers))
      await put(`units/${unitOf(job)}`, 0, active + "\n");
    for (const job of markers) await put(`state/rearm-pending-${job}`, 10);
    for (const job of jobs)
      await put(`stamps/stamp-${unitOf(job)}`, ranSince.includes(job) ? 15 : 5);
    const script = [
      "set -euo pipefail",
      "service=festival-radar",
      'scheduler_state="$ROOT/state"',
      systemctl,
      helper.replaceAll("/var/lib/systemd/timers", "$ROOT/stamps"),
      action,
    ].join("\n");
    const result = spawnSync("bash", ["-c", script], {
      env: { ...process.env, ROOT: root, FAIL_CALL: fail },
      encoding: "utf8",
    });
    const state = {};
    for (const job of jobs)
      state[job] = (await readFile(`${root}/units/${unitOf(job)}`, "utf8")).trim();
    return {
      ...result,
      log: await readFile(path.join(root, "calls"), "utf8"),
      timers: state,
      markers: (await readdir(path.join(root, "state"))).map((name) =>
        name.replace("rearm-pending-", ""),
      ),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test("provider timers enable independently without stopping in-flight services", async () => {
  const result = await run(deployment);
  assert.equal(result.status, 0, result.stderr);
  for (const job of jobs)
    assert.ok(result.log.includes(`enable --now festival-radar-collection-${job}.timer`));
  assert.deepEqual(result.timers, everyJob("active"));
  assert.deepEqual(result.markers, []);
  assert.equal(result.stderr, "");
  assert.doesNotMatch(result.log, /stop .*service/);
});
test("partial timer activation inhibits all providers without interrupting service writes", async () => {
  for (const job of jobs) {
    const result = await run(deployment, {
      fail: `enable --now festival-radar-collection-${job}.timer`,
    });
    assert.equal(result.status, 6);
    assert.deepEqual(result.timers, everyJob("inactive"));
    assert.deepEqual(result.markers.sort(), [...jobs].sort());
    for (const stopped of jobs)
      assert.ok(result.log.includes(`disable --now festival-radar-collection-${stopped}.timer`));
    assert.doesNotMatch(result.log, /stop .*service/);
  }
});
test("timer pause attempts all providers and propagates failure", async () => {
  const result = await run("pause_provider_timers", {
    fail: "disable --now festival-radar-collection-playlists-db.timer",
  });
  assert.notEqual(result.status, 0);
  for (const job of jobs)
    assert.ok(result.log.includes(`disable --now festival-radar-collection-${job}.timer`));
});

test("a deployment keeps a paused timer off, says so and starts the others", async () => {
  for (const paused of jobs) {
    const result = await run(deployment, {
      timers: { ...everyJob("active"), [paused]: "inactive" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.timers, { ...everyJob("active"), [paused]: "inactive" });
    assert.equal(
      result.stderr,
      `${unitOf(paused)} was already off and stays off; ` +
        `to start it, run: systemctl enable --now ${unitOf(paused)}\n`,
    );
    assert.deepEqual(result.markers, []);
  }
});
test("a deployment starts a timer that is new or that a failed deployment switched off", async () => {
  const [paused, failed, added] = jobs;
  const result = await run(deployment, {
    timers: { [paused]: "inactive", [failed]: "inactive" },
    markers: [failed],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.timers, { [paused]: "inactive", [failed]: "active", [added]: "active" });
  assert.deepEqual(result.markers, []);
});
test("a timer that runs while a failed deployment stops it starts with the next one", async () => {
  const result = await run(`LATE_RUN=1\npause_provider_timers\nLATE_RUN=\n${deployment}`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.timers, everyJob("active"));
  assert.deepEqual(result.markers, []);
  assert.equal(result.stderr, "");
});
test("an operator pause counts again once the timer ran after the failed deployment", async () => {
  const [resumed, failed] = jobs;
  const result = await run(deployment, {
    timers: everyJob("inactive"),
    markers: [resumed, failed],
    ranSince: [resumed],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.timers[resumed], "inactive");
  assert.equal(result.timers[failed], "active");
});
