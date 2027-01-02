import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, chmod } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { IMPORT_EVENT_REASONS } from "../lib/ingestion/import-event-queue.ts";
const code = await readFile("scripts/deploy/db-due-scheduler", "utf8"),
  sha = "a".repeat(40);
async function fixture(
  action,
  {
    stamp = sha,
    audit = "DB_DUE_TICK fetch_ok=0 idle=1 fetch_error=0 drain_ok=1 drain_error=0 delivered=0",
    duplicate = false,
    timer = "active",
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "due-scheduler-")),
    app = path.join(root, "app"),
    release = path.join(app, "releases", sha),
    state = path.join(root, "state");
  await mkdir(release, { recursive: true });
  await symlink(release, path.join(app, "current"));
  await writeFile(path.join(release, "DEPLOYED_COMMIT"), stamp);
  await mkdir(state, { mode: 0o755 });
  await chmod(state, 0o755);
  await writeFile(path.join(state, "last-tick"), Math.floor(Date.now() / 1000) + " 0 0\n", {
    mode: 0o644,
  });
  await writeFile(path.join(state, "rearm-pending"), "");
  await mkdir(path.join(app, "shared/ingestion"), { recursive: true });
  await writeFile(path.join(app, "shared/ingestion/source-fetch.lock"), "", { mode: 0o640 });
  await chmod(path.join(app, "shared/ingestion/source-fetch.lock"), 0o640);
  await mkdir(path.join(root, "audit"), { mode: 0o700 });
  await chmod(path.join(root, "audit"), 0o700);
  const mapped = code
    .replaceAll("/opt/festival-radar", app)
    .replaceAll("/var/lib/festival-radar-scheduler", state)
    .replaceAll("/run/festival-radar-activation.lock", path.join(root, "activation.lock"))
    .replaceAll("/run/festival-radar-db-due", path.join(root, "audit"))
    .replaceAll("%U:%a", "%u:%a")
    .replaceAll("www-data:640", process.getuid() + ":640")
    .replaceAll("0:755", process.getuid() + ":755")
    .replaceAll("0:644", process.getuid() + ":644")
    .replaceAll("0:700", process.getuid() + ":700")
    .replaceAll("0:600", process.getuid() + ":600");
  const stub =
    String.raw`id(){ printf '0\n'; }
systemctl(){ printf '%s\n' "$*" >>` +
    String.raw` "$CHECK_DIR/calls"; if [[ "$1" == start ]]; then printf` +
    String.raw` '%s\n' "$TICK_AUDIT" > "$CHECK_DIR/audit/tick.audit";chmod` +
    String.raw` 600 "$CHECK_DIR/audit/tick.audit";else printf` +
    String.raw` 'LoadState=loaded\n';if [[ "$DUPLICATE" == true ]];then` +
    String.raw` printf 'LoadState=loaded\n';fi;if [[ "$*" == *.timer` +
    String.raw` ]];then printf` +
    String.raw` 'ActiveState=%s\nUnitFileState=enabled\n' "$TIMER";else printf` +
    String.raw` 'ActiveState=inactive\nUnitFileState=\n';fi;fi; }`;
  const file = path.join(root, "scheduler");
  await writeFile(file, stub + "\n" + mapped);
  const result = spawnSync("bash", [file, sha, action], {
    encoding: "utf8",
    env: {
      ...process.env,
      CHECK_DIR: root,
      TICK_AUDIT: audit,
      DUPLICATE: String(duplicate),
      TIMER: timer,
    },
  });
  return {
    root,
    result,
    heartbeat: await readFile(path.join(state, "last-tick"), "utf8"),
    calls: await readFile(path.join(root, "calls"), "utf8").catch(() => ""),
    rearmPending: existsSync(path.join(state, "rearm-pending")),
  };
}
test("scheduler health is bounded, current and exact-release gated", async () => {
  for (const values of [{}, { stamp: "b".repeat(40) }, { duplicate: true }]) {
    const h = await fixture("health", values);
    try {
      if (values.stamp) {
        assert.equal(h.result.status, 4);
        assert.equal(h.calls, "");
      } else {
        assert.equal(h.result.status, 0, h.result.stderr);
        const r = JSON.parse(h.result.stdout.slice("DB_DUE_SCHEDULER_HEALTH ".length));
        assert.equal(r.tickStale, 0);
        assert.equal(r.dueTimerActive, values.duplicate ? "error" : "active");
      }
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  }
});
test("scheduled tick validates its complete audit before persisting heartbeat", async () => {
  for (const audit of [
    "DB_DUE_TICK fetch_ok=0 idle=1 fetch_error=0 drain_ok=1 drain_error=0 delivered=0",
    "malformed",
    "DB_DUE_TICK fetch_ok=1 idle=1 fetch_error=0 drain_ok=1 drain_error=0 delivered=0",
  ]) {
    const h = await fixture("tick", { audit });
    try {
      assert.equal(h.result.status, audit.includes("fetch_ok=0 idle=1") ? 0 : 6, h.result.stderr);
      if (h.result.status === 0) assert.match(h.result.stdout, /^DB_DUE_TICK /);
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  }
});

test("only a tick of the running timer ends the rearm promise of a failed deployment", async () => {
  for (const [action, timer, rearmPending] of [
    ["tick", "active", false],
    ["tick", "inactive", true],
    ["health", "active", true],
  ]) {
    const h = await fixture(action, { timer });
    try {
      assert.equal(h.result.status, 0, h.result.stderr);
      assert.equal(h.rearmPending, rearmPending, action + " " + timer);
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  }
});

test("scheduled tick persists a failure heartbeat with only an allowlisted collection stage", async () => {
  const valid = "DB_DUE_TICK fetch_ok=0 idle=0 fetch_error=1 drain_ok=1 drain_error=0 delivered=0";
  for (const [audit, status] of [
    ...["capture_cleanup", "claim", "fetch", "extraction", "source_setup"].map((stage) => [
      valid + " stage=" + stage,
      1,
    ]),
    [valid + " stage=private", 6],
    [
      valid.replace("fetch_error=1", "fetch_error=0").replace("idle=0", "idle=1") + " stage=fetch",
      6,
    ],
  ]) {
    const h = await fixture("tick", { audit });
    try {
      assert.equal(h.result.status, status, audit);
      assert.equal(h.result.stdout.trim(), status === 1 ? audit : "");
      if (status === 1) assert.match(h.heartbeat, /^\d+ 1 0\n$/);
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  }
});

test("scheduled tick accepts import event counts with reason codes and nothing else", async () => {
  const drained =
    "DB_DUE_TICK fetch_ok=0 idle=0 fetch_error=1 drain_ok=1 drain_error=0 delivered=100";
  // One drain handles ten events, so the longest line names the ten longest reasons.
  const longest = IMPORT_EVENT_REASONS.toSorted((a, b) => b.length - a.length).slice(0, 10);
  const settled = " import_settled=" + longest.map((reason) => reason + ":1").join(",");
  for (const [audit, status] of [
    [drained + " import_failed=10", 1],
    [drained + " stage=capture_cleanup import_failed=0" + settled, 1],
    [drained + " import_failed=10 request_failed=1 reply_failed=10" + settled, 1],
    [drained + " import_failed=0 reply_failed=1", 1],
    [drained + " import_failed=0 reply_failed=11", 6],
    [drained + " import_failed=0 request_failed=2", 6],
    [drained + " request_failed=1", 6],
    [drained + " import_failed=11", 6],
    [drained + settled, 6],
    [drained + " import_failed=0 import_settled=Private-text:1", 6],
    [
      drained.replace("drain_ok=1 drain_error=0", "drain_ok=0 drain_error=1").replace("100", "0") +
        " import_failed=1",
      6,
    ],
  ]) {
    const h = await fixture("tick", { audit });
    try {
      assert.equal(h.result.status, status, audit);
      assert.equal(h.result.stdout.trim(), status === 1 ? audit : "");
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  }
});
