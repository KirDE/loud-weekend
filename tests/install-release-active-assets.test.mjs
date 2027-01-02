import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdtemp,
  mkdir,
  chmod,
  readFile,
  readdir,
  readlink,
  stat,
  writeFile,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const sha = "a".repeat(40),
  oldSha = "b".repeat(40);
const timer = "festival-radar-db-due.timer";
const scheduler = "festival-radar-db-due-scheduler.service";
const tick = "festival-radar-db-due@tick.service";
const providerTimers = ["playlists-db", "playlists-youtube", "artist-enrichment"].map(
  (job) => `festival-radar-collection-${job}.timer`,
);
const activeImage = "sha256:" + "d".repeat(64),
  loadedImage = "sha256:" + "c".repeat(64);
const assets = [
  "system/festival-radar-db-due@.service",
  "system/" + scheduler,
  "system/" + timer,
  "libexec/start-db-due",
  "libexec/db-due-scheduler",
  "libexec/check-db-due-tick-ready",
];
const hostFiles = [
  "libexec/run-web-release",
  ...["vhost", "vhost_ssl", "vhost_nginx"].map((name) => `vhosts/loudweekend.eu/conf/${name}.conf`),
];

const scenario = (title, value) => `${title}: ${JSON.stringify(value)}`;

// Run the whole installer, including real archive extraction, asset snapshots,
// symlink transitions and EXIT trap. All privileged paths are mapped into /tmp;
// systemctl, runtime/migrations, HTTP and ownership commands are local stubs.
async function fixture(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "install-active-assets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = dir + "/app",
    activeSha = options.repeat ? sha : oldSha,
    oldRelease = root + "/releases/" + activeSha;
  const release = root + "/releases/" + sha,
    stage = dir + "/stage/app";
  const mapped = (text) =>
    text
      .replaceAll("/opt/festival-radar", root)
      .replaceAll("/etc/systemd/system", dir + "/system")
      .replaceAll("/usr/local/libexec/festival-radar", dir + "/libexec")
      .replaceAll("/var/lib/festival-radar-scheduler", dir + "/scheduler")
      .replaceAll("/var/www/vhosts/system", dir + "/vhosts")
      .replaceAll("/run/festival-radar", dir + "/run/festival-radar")
      .replaceAll("stat -c %U:%a", "stat -c %u:%a")
      .replaceAll("www-data:640", process.getuid() + ":640")
      .replaceAll("0:755", process.getuid() + ":755")
      .replaceAll("0:700", process.getuid() + ":700")
      .replaceAll("0:644", process.getuid() + ":644");
  for (const p of [
    oldRelease,
    root + "/shared",
    root + "/deploy-env",
    stage + "/scripts/deploy",
    stage + "/.runtime/npm/bin",
    dir + "/system",
    dir + "/libexec",
    dir + "/scheduler",
    dir + "/run",
    dir + "/bin",
  ])
    await mkdir(p, { recursive: true });
  await chmod(dir + "/scheduler", 0o755);
  await chmod(root + "/deploy-env", 0o700);
  if (!options.fresh) {
    await writeFile(oldRelease + "/DEPLOYED_COMMIT", options.oldStamp || activeSha);
    await writeFile(oldRelease + "/CONTAINER_IMAGE_ID", activeImage + "\n");
    await mkdir(oldRelease + "/node_modules");
    await writeFile(root + `/deploy-env/${activeSha}.env`, "PRIOR_ENV=true\n");
    await symlink(oldRelease, root + "/current");
    if (options.repeat) await writeFile(dir + "/image-tag", activeImage + "\n");
  }
  await writeFile(root + "/shared/production.env", "PRIOR_ENV=true\n");
  const prior = new Map();
  for (const asset of assets) {
    const value = `prior ${asset} ${oldSha}\n`;
    prior.set(asset, value);
    await writeFile(dir + "/" + asset, value);
  }
  for (const file of options.fresh || options.noHostFiles ? [] : hostFiles) {
    await mkdir(path.dirname(dir + "/" + file), { recursive: true });
    await writeFile(dir + "/" + file, `prior ${file}\n`);
  }
  await options.prepareShared?.(root + "/shared", dir);
  await writeFile(stage + "/DEPLOYED_COMMIT", sha);
  await writeFile(
    stage + "/CONTAINER_IMAGE_SHA256",
    (options.badChecksum
      ? "0".repeat(64)
      : createHash("sha256").update("mock Docker archive").digest("hex")) + "\n",
  );
  await writeFile(stage + "/CONTAINER_IMAGE.tar", "mock Docker archive");
  await writeFile(stage + "/server.js", "");
  await chmod(stage + "/server.js", 0o606);
  await writeFile(stage + "/scripts/deploy/run-web-release", "#!/bin/bash\nexit 0\n");
  await writeFile(stage + "/.runtime/npm/bin/npm-cli.js", "// unused");
  await writeFile(
    stage + "/.runtime/node",
    `#!/bin/bash
if [[ "$1" == -e ]]; then exec "$NODE_BIN" "$@"; fi
if [[ "$1" == *npm-cli.js ]]; then [[ "$FAIL_NPM" != true ]] || exit 8; mkdir node_modules; fi
exit 0
`,
    { mode: 0o755 },
  );
  for (const name of [
    "db-due-assets.sh",
    "db-due-scheduler-assets.sh",
    "start-db-due",
    "db-due-scheduler",
    "check-db-due-tick-ready",
    "provider-timers.sh",
  ])
    await writeFile(
      stage + "/scripts/deploy/" + name,
      mapped(await readFile("scripts/deploy/" + name, "utf8")),
      { mode: 0o755 },
    );
  await cp("scripts/backup", stage + "/scripts/backup", { recursive: true });
  await writeFile(stage + "/scripts/deploy/check-python-release.sh", "#!/bin/bash\nexit 0\n");
  await writeFile(
    stage + "/scripts/deploy/reconfigure-webserver.sh",
    `#!/bin/bash
cat "$FIXTURE/vhosts/$1/conf/vhost.conf" | head -n 1 >> "$FIXTURE/log"
grep -q '^${options.refuseVhost ? "prior" : ""}' "$FIXTURE/vhosts/$1/conf/vhost.conf"
`,
  );
  // The active copy of the same commit has the same script. A rollback runs it from there.
  if (options.repeat)
    await cp(stage + "/scripts/deploy", oldRelease + "/scripts/deploy", { recursive: true });
  const stubs = {
    docker: `#!/bin/bash
printf '%s\\n' "$1" >> "$FIXTURE/docker.log"
case "$1" in
 load) echo ${loadedImage} > "$FIXTURE/image-tag"; [[ "$FAIL_LOAD" != true ]] || exit 141 ;;
 run) case "$FAIL_MIGRATION" in true) exit 1 ;; signal) kill -TERM "$PPID" ;; esac ;;
 image)
   if [[ "$2" == tag ]]; then
     [[ "$FAIL_RETURN" != true || "$3" != ${activeImage} ]] && echo "$3" > "$FIXTURE/image-tag"
   elif [[ "$*" == *org.opencontainers.image.revision* ]]; then echo "${sha}"
   else cat "$FIXTURE/image-tag"; fi ;;
 *) exit 2 ;;
esac
`,
    tar: `#!/bin/bash
printf 'tar %s\\n' "$*" >> "$FIXTURE/owners"
exec /usr/bin/tar "$@"
`,
    mv: `#!/bin/bash
[[ "$3" != */.repeat ]] || stat -c 'swap %a' "$3/server.js" >> "$FIXTURE/owners"
[[ "$FAIL_RETURN" != true || "$3" != */.replaced ]] && exec /usr/bin/mv "$@"
`,
    rm: `#!/bin/bash
[[ "$KEEP_INPUTS" != true || "$2" != "$FIXTURE/release.tar.gz" ]] && exec /usr/bin/rm "$@"
`,
    install: `#!/bin/bash
printf 'install %s\\n' "$*" >> "$FIXTURE/owners"
args=()
while (( $# )); do case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
exec /usr/bin/install "\${args[@]}"
`,
    chown: `#!/bin/bash
printf 'chown %s\\n' "$*" >> "$FIXTURE/owners"
case "$FAIL_CHOWN" in release) [[ "$1" != -R ]] ;; shared) [[ "$1" == -R ]] ;; esac
`,
    // The former owner of shared, until the installer gives the directory to root.
    stat: `#!/bin/bash
[[ "$2" == %u:%g ]] || exec /usr/bin/stat "$@"
if tail -n 1 "$FIXTURE/owners" 2>/dev/null | grep -q ^install; then echo 0:0; else echo 33:33; fi
`,
    setpriv: `#!/bin/bash
printf 'setpriv %s\\n' "$*" >> "$FIXTURE/owners"
while [[ "$1" == --* ]]; do shift; done
exec "$@"
`,
    readlink: `#!/bin/bash
[[ "$SIGNAL_AT" != "$1" ]] || pkill -TERM -f "$FIXTURE/installer"
exec /usr/bin/readlink "$@"
`,
    cat: `#!/bin/bash
[[ -z "$SIGNAL_AT" || "$1" != */"$SIGNAL_AT" ]] || pkill -TERM -f "$FIXTURE/installer"
exec /usr/bin/cat "$@"
`,
    sleep: "#!/bin/bash\nexit 0\n",
    ln:
      '#!/bin/bash\nif [[ "$2" == "$NEW_RELEASE" && "$ACTIVATION" ==' +
      ' before ]]; then exit 9; fi\nif [[ "$2" == "$NEW_RELEASE" && ' +
      '"$ACTIVATION" == before-stamp ]]; then\n  /usr/bin/rm "$OLD_R' +
      'ELEASE/DEPLOYED_COMMIT"; exit 9\nfi\nif [[ "$2" == "$OLD_RELEA' +
      'SE" && "$ROLLBACK_FAIL" == true ]]; then exit 9; fi\n/usr/bin' +
      '/ln "$@" || exit\nif [[ "$2" == "$NEW_RELEASE" ]]; then\n  cas' +
      'e "$ACTIVATION" in after) exit 9 ;; missing) /usr/bin/rm "$3' +
      '"; exit 9 ;; stamp) /usr/bin/rm "$2/DEPLOYED_COMMIT"; exit 9' +
      " ;; esac\nfi\n",
    cp: `#!/bin/bash
if [[ "$RESTORE_FAIL" == true && "$3" == *scheduler.*/1 ]]; then echo simulated-restore-failure >&2; exit 12; fi
exec /usr/bin/cp "$@"
`,
    curl: `#!/bin/bash
if [[ "$*" == *health/deployment/* ]]; then
  printf '{"status":"ok","commit":"%s","database":"ok","catalog":"database"}' "$HEALTH_SHA"
else exit 1; fi
`,
    systemctl: `#!/bin/bash
printf '%s\\n' "$*" >> "$FIXTURE/log"
unit="\${@: -1}"
[[ "$1" != restart ]] || cat "$FIXTURE/libexec/run-web-release" >> "$FIXTURE/log"
case "$1" in
  show) if [[ -f "$FIXTURE/system/$unit" ]]; then echo loaded; else echo not-found; fi ;;
  is-enabled) if [[ -f "$FIXTURE/state-$unit" ]]; then cut -d ' ' -f1 "$FIXTURE/state-$unit"; else echo disabled; fi ;;
  is-active) if [[ -f "$FIXTURE/state-$unit" ]]; then cut -d ' ' -f2 "$FIXTURE/state-$unit"; else echo inactive; fi ;;
  disable) echo 'disabled inactive' > "$FIXTURE/state-$unit" ;;
  enable) echo 'enabled active' > "$FIXTURE/state-$unit"
    if [[ "$unit" == festival-radar-db-due.timer && "$PARTIAL_ENABLE" == true ]]; then exit 7; fi ;;
  restart) cat "$APP/current/CONTAINER_IMAGE_ID" "$APP/shared/production.env" >> "$FIXTURE/restarts" ;;
  stop) : ;; # Failed oneshots stay failed; stopping does not reset them.
  reset-failed) echo 'disabled inactive' > "$FIXTURE/state-$unit" ;;
  daemon-reload)
    for service in ${scheduler} ${tick}; do
      if [[ "$NEW_FAILED_UNIT" == "$service" || "$NEW_FAILED_UNIT" == both ]]; then
        echo 'disabled failed' > "$FIXTURE/state-$service"
      fi
    done ;;
esac
`,
  };
  for (const [name, content] of Object.entries(stubs))
    await writeFile(dir + "/bin/" + name, content, { mode: 0o755 });
  await writeFile(
    dir + "/state-" + timer,
    options.paused ? "disabled inactive\n" : "enabled active\n",
  );
  for (const unit of [scheduler, tick])
    await writeFile(
      dir + "/state-" + unit,
      options.oldFailures ? "disabled failed\n" : "disabled inactive\n",
    );
  for (const unit of providerTimers) {
    const paused = options.playlistsPaused === true || options.playlistsPaused?.includes(unit);
    await writeFile(dir + "/system/" + unit, "");
    await writeFile(dir + "/state-" + unit, paused ? "disabled inactive\n" : "enabled active\n");
  }
  await writeFile(
    dir + "/installer",
    mapped(await readFile("scripts/deploy/install-release.sh", "utf8")),
  );
  const deploy = async (options = {}) => {
    const archive = dir + "/release.tar.gz";
    const packed = spawnSync("tar", ["-czf", archive, "-C", dir + "/stage", "app"], {
      encoding: "utf8",
    });
    assert.equal(packed.status, 0, packed.stderr);
    await writeFile(dir + "/env", "NEW_ENV=true\n");
    const command = [dir + "/installer", archive, sha, dir + "/env"];
    if (options.lostConnection)
      command.unshift("-c", 'bash "$0" "$@" 2>&1 | true; exit "${PIPESTATUS[0]}"');
    const result = spawnSync("bash", command, {
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        PATH: dir + "/bin:" + process.env.PATH,
        FIXTURE: dir,
        APP: root,
        NODE_BIN: process.execPath,
        NEW_RELEASE: release,
        OLD_RELEASE: oldRelease,
        NEW_SHA: sha,
        HEALTH_SHA: options.unhealthy ? oldSha : sha,
        FAIL_CHOWN: options.failChown || "",
        FAIL_NPM: String(!!options.failNpm),
        FAIL_LOAD: String(!!options.failLoad),
        FAIL_MIGRATION: String(options.failMigration),
        FAIL_RETURN: String(!!options.failReturn),
        SIGNAL_AT: options.signalAt || "",
        KEEP_INPUTS: String(!!options.keepInputs),
        ACTIVATION: options.activation || "",
        ROLLBACK_FAIL: String(!!options.rollbackFail),
        RESTORE_FAIL: String(!!options.restoreFail),
        PARTIAL_ENABLE: String(!!options.partialEnable),
        NEW_FAILED_UNIT: options.newFailedUnit || "",
      },
    });
    const log = await readFile(dir + "/log", "utf8").catch(() => {
      if (options.badChecksum || options.prepareShared || options.failLoad || options.signalAt)
        return "";
      throw new Error("installer exited early: " + result.status + " " + result.stderr);
    });
    const owners = await readFile(dir + "/owners", "utf8").catch(() => "");
    return { dir, root, release, oldRelease, prior, result, log, owners: owners.split("\n") };
  };
  return { ...(await deploy(options)), deploy };
}

async function assertNew(h) {
  for (const asset of assets) {
    const value = await readFile(h.dir + "/" + asset, "utf8");
    assert.notEqual(value, h.prior.get(asset), asset);
    assert.ok(!value.includes(oldSha), asset);
    if (asset.endsWith("@.service") || asset.endsWith("scheduler.service"))
      assert.ok(value.includes(sha), asset);
    if (asset.startsWith("libexec/"))
      assert.equal(
        value,
        await readFile(h.release + "/scripts/deploy/" + path.basename(asset), "utf8"),
        asset,
      );
  }
}
async function assertBackupReady(h) {
  const backup = "festival-radar-database-backup";
  assert.equal(await readFile(`${h.dir}/state-${backup}.timer`, "utf8"), "enabled active\n");
  // The timer is always on. Its job stays off until the operator has configured the storage.
  const job = await readFile(`${h.dir}/system/${backup}.service`, "utf8");
  assert.match(job, /^ConditionPathExists=\/etc\/festival-radar\/database-backup\/settings\.env$/m);
}
async function assertOff(h) {
  assert.equal(await readFile(h.dir + "/state-" + timer, "utf8"), "disabled inactive\n");
  assert.doesNotMatch(h.log, /reset-failed/);
}

test("rearm clears old failed units", async (t) => {
  const armed = await fixture(t, { oldFailures: true });
  assert.equal(armed.result.status, 0, armed.result.stderr);
  assert.equal(await readlink(armed.root + "/current"), armed.release);
  await assertNew(armed);
  await assertBackupReady(armed);
  const beforeLoad = armed.log.split("daemon-reload")[0];
  for (const unit of [scheduler, tick]) {
    assert.ok(beforeLoad.includes(`reset-failed ${unit}\n`));
    assert.equal(await readFile(armed.dir + "/state-" + unit, "utf8"), "disabled inactive\n");
  }
  assert.equal(await readFile(armed.dir + "/state-" + timer, "utf8"), "enabled active\n");
});

test("rearm preserves a paused timer and the diagnostics of old failed units", async (t) => {
  const paused = await fixture(t, { paused: true, oldFailures: true });
  assert.equal(paused.result.status, 0, paused.result.stderr);
  await assertNew(paused);
  await assertOff(paused);
  for (const unit of [scheduler, tick])
    assert.equal(await readFile(paused.dir + "/state-" + unit, "utf8"), "disabled failed\n");
});

for (const failedUnit of [scheduler, tick, "both"])
  test(
    scenario(
      "a new failed scheduler or tick refuses rearm and keeps new pinned assets",
      failedUnit,
    ),
    async (t) => {
      const h = await fixture(t, { newFailedUnit: failedUnit });
      assert.equal(h.result.status, 6, h.result.stderr);
      assert.match(h.result.stderr, /rearm state ambiguous/);
      assert.equal(await readlink(h.root + "/current"), h.release);
      await assertNew(h);
      await assertOff(h);
      assert.doesNotMatch(h.log, /enable --now festival-radar-db-due.timer/);
      for (const unit of failedUnit === "both" ? [scheduler, tick] : [failedUnit])
        assert.equal(await readFile(h.dir + "/state-" + unit, "utf8"), "disabled failed\n");
    },
  );

test("real failed-health rollback selects prior stamped release, environment and exact asset snapshot", async (t) => {
  const h = await fixture(t, { unhealthy: true, newFailedUnit: "both" });
  assert.equal(h.result.status, 1, h.result.stderr);
  assert.match(h.result.stderr, /active release: b{40}; restored: previous release, web unit, /);
  assert.equal(await readlink(h.root + "/current"), h.oldRelease);
  for (const asset of assets)
    assert.equal(await readFile(h.dir + "/" + asset, "utf8"), h.prior.get(asset));
  assert.equal(await readFile(h.root + "/shared/production.env", "utf8"), "PRIOR_ENV=true\n");
  await assertOff(h);
  assert.doesNotMatch(h.log, /enable --now festival-radar-db-due.timer/);
});

for (const [failure, status] of [
  [{ activation: "before" }, 9],
  [{ unhealthy: true }, 1],
  [{ newFailedUnit: tick }, 6],
])
  test(
    scenario("a failed deployment only postpones ingestion until the next healthy one", failure),
    async (t) => {
      const failed = await fixture(t, failure);
      assert.equal(failed.result.status, status, failed.result.stderr);
      await assertOff(failed);

      const next = await failed.deploy();
      assert.equal(next.result.status, 0, next.result.stderr);
      assert.equal(await readFile(next.dir + "/state-" + timer, "utf8"), "enabled active\n");
      assert.match(failed.result.stderr, /ingestion timer stays off until the next successful/);
      assert.doesNotMatch(next.result.stderr, /ingestion timer/);
    },
  );

async function assertActiveRelease(h, activeSha) {
  assert.equal(await readlink(h.root + "/current"), h.oldRelease);
  assert.equal(await readFile(h.oldRelease + "/DEPLOYED_COMMIT", "utf8"), activeSha);
  assert.equal(await readFile(h.oldRelease + "/CONTAINER_IMAGE_ID", "utf8"), activeImage + "\n");
  assert.ok((await readdir(h.oldRelease)).includes("node_modules"));
  for (const asset of assets)
    assert.equal(await readFile(h.dir + "/" + asset, "utf8"), h.prior.get(asset));
  await assert.rejects(readFile(h.dir + "/system/festival-radar.service"), { code: "ENOENT" });
  for (const file of ["/shared/production.env", `/deploy-env/${activeSha}.env`])
    assert.equal(await readFile(h.root + file, "utf8"), "PRIOR_ENV=true\n", file);
}

for (const [failure, restored] of [
  [
    { failMigration: true },
    "ingestion scheduler, ingestion service, shared directory owner, playlist and enrichment timers",
  ],
  [
    { failMigration: "signal" },
    "ingestion scheduler, ingestion service, shared directory owner, playlist and enrichment timers",
  ],
  [
    { activation: "before" },
    "web unit, ingestion scheduler, ingestion service, web server files, production.env, shared directory owner, " +
      "playlist and enrichment timers",
  ],
  [
    { unhealthy: true },
    "previous release, web unit, ingestion scheduler, ingestion service, web server files, production.env, " +
      "shared directory owner, web service (health not checked), playlist and enrichment timers",
  ],
  [{ activation: "before", lostConnection: true }],
  [{ unhealthy: true, lostConnection: true }],
])
  test(
    scenario(
      "a failed deployment gives the active release its environment and playlist timers back",
      failure,
    ),
    async (t) => {
      const h = await fixture(t, failure);
      assert.notEqual(h.result.status, 0);
      await assertActiveRelease(h, oldSha);
      for (const input of ["/env", "/release.tar.gz"])
        await assert.rejects(readFile(h.dir + input), { code: "ENOENT" });
      assert.ok(h.owners.includes(`chown 33:33 ${h.root}/shared`));
      for (const unit of providerTimers)
        assert.equal(await readFile(h.dir + "/state-" + unit, "utf8"), "enabled active\n");
      // The timers run again, so no marker may undo a later pause by an operator.
      const markers = await readdir(h.dir + "/scheduler");
      assert.ok(!markers.some((name) => name.startsWith("rearm-pending-")));
      if (restored)
        assert.ok(h.result.stderr.includes(`active release: ${oldSha}; restored: ${restored}\n`));
      if (failure.unhealthy)
        assert.equal(
          await readFile(h.dir + "/restarts", "utf8"),
          `${loadedImage}\nNEW_ENV=true\n${activeImage}\nPRIOR_ENV=true\n`,
        );
    },
  );

test("a failed deployment leaves paused playlist timers off", async (t) => {
  const paused = await fixture(t, { activation: "before", playlistsPaused: true });
  assert.equal(paused.result.status, 9, paused.result.stderr);
  for (const unit of providerTimers)
    assert.equal(await readFile(paused.dir + "/state-" + unit, "utf8"), "disabled inactive\n");
});

const copy = "release directory, container image, web unit, ingestion scheduler, ";
for (const [failure, restored] of [
  [{ failLoad: true }, "container image"],
  [{ failNpm: true }, "ingestion scheduler, ingestion service, shared directory owner"],
  [
    { failMigration: true },
    "ingestion scheduler, ingestion service, shared directory owner, playlist and enrichment timers",
  ],
  [
    { failChown: "release" },
    "ingestion scheduler, ingestion service, shared directory owner, playlist and enrichment timers",
  ],
  [
    { activation: "before" },
    copy +
      "ingestion service, web server files, production.env, shared directory owner, playlist and enrichment timers",
  ],
  [
    { unhealthy: true },
    copy +
      "ingestion service, web server files, production.env, shared directory owner, " +
      "web service (health not checked), playlist and enrichment timers",
  ],
  [{ unhealthy: true, lostConnection: true }],
])
  test(
    scenario("a failed repeat of the active commit keeps its complete copy", failure),
    async (t) => {
      const h = await fixture(t, { repeat: true, ...failure });
      assert.notEqual(h.result.status, 0);
      await assertActiveRelease(h, sha);
      assert.equal(await readFile(h.dir + "/image-tag", "utf8"), activeImage + "\n");
      assert.deepEqual(await readdir(h.root + "/releases"), [sha]);
      assert.deepEqual(await readdir(h.root + "/deploy-env"), [sha + ".env"]);
      for (const unit of providerTimers)
        assert.equal(await readFile(h.dir + "/state-" + unit, "utf8"), "enabled active\n");
      if (restored)
        assert.ok(h.result.stderr.includes(`active release: ${sha}; restored: ${restored}\n`));

      const next = await h.deploy();
      assert.equal(next.result.status, 0, next.result.stderr);
      assert.equal(await readFile(h.release + "/CONTAINER_IMAGE_ID", "utf8"), loadedImage + "\n");
      assert.equal(await readFile(h.dir + "/image-tag", "utf8"), loadedImage + "\n");
      assert.deepEqual(await readdir(h.root + "/releases"), [sha]);
      for (const file of ["/shared/production.env", `/deploy-env/${sha}.env`])
        assert.equal(await readFile(h.root + file, "utf8"), "NEW_ENV=true\n", file);
      await assertNewHostFiles(h);
    },
  );

test("a failed repeat names the copy that it cannot restore", async (t) => {
  const lost = await fixture(t, { repeat: true, unhealthy: true, failReturn: true });
  assert.equal(lost.result.status, 1, lost.result.stderr);
  assert.match(
    lost.result.stderr,
    /active release: uncertain; NOT restored: release directory, container image\n/,
  );
  assert.ok((await readdir(lost.root + "/releases/.replaced")).includes("node_modules"));
});

test("a healthy new copy stays with its image, even if a later step fails", async (t) => {
  const late = await fixture(t, { repeat: true, newFailedUnit: tick });
  assert.equal(late.result.status, 6, late.result.stderr);
  assert.doesNotMatch(late.result.stderr, /restored: /);
  assert.equal(await readFile(late.release + "/CONTAINER_IMAGE_ID", "utf8"), loadedImage + "\n");
  assert.equal(await readFile(late.dir + "/image-tag", "utf8"), loadedImage + "\n");
  assert.deepEqual(await readdir(late.root + "/releases"), [sha]);
});

const pauses = {
  "after a rearm": [{}, 0, (h) => writeFile(h.dir + "/state-" + timer, "disabled inactive\n")],
  "after a failed deployment": [
    { activation: "before" },
    9,
    (h) => rm(h.dir + "/scheduler/rearm-pending"),
  ],
  "before a failed deployment": [
    { paused: true, activation: "before" },
    9,
    (h) => assert.doesNotMatch(h.result.stderr, /ingestion timer/),
  ],
};
for (const [moment, [options, status, pause]] of Object.entries(pauses))
  test(`an operator pause survives ${moment}`, async (t) => {
    const paused = await fixture(t, options);
    assert.equal(paused.result.status, status, paused.result.stderr);
    await pause(paused);
    const next = await paused.deploy();
    assert.equal(next.result.status, 0, next.result.stderr);
    await assertOff(next);
    assert.match(next.result.stderr, /ingestion timer was already off and stays off/);
  });

test("an ambiguous timer state never promises a rearm by the next deployment", async (t) => {
  const failed = await fixture(t, { activation: "before" });
  assert.equal(failed.result.status, 9, failed.result.stderr);
  await writeFile(failed.dir + "/state-" + timer, "enabled inactive\n");
  const refused = await failed.deploy();
  assert.equal(refused.result.status, 6, refused.result.stderr);
  assert.match(refused.result.stderr, /DB-due timer state ambiguous/);
  assert.doesNotMatch(refused.result.stderr, /ingestion timer/);
});

test("a failure before the switch restores every asset of the active release", async (t) => {
  const before = await fixture(t, { activation: "before" });
  assert.equal(before.result.status, 9, before.result.stderr);
  assert.equal(await readlink(before.root + "/current"), before.oldRelease);
  for (const asset of assets)
    assert.equal(await readFile(before.dir + "/" + asset, "utf8"), before.prior.get(asset));
  await assertOff(before);
});

for (const options of [
  { activation: "after" },
  { activation: "missing" },
  { activation: "stamp" },
  { activation: "before-stamp" },
  { failChown: "release" },
  { unhealthy: true, rollbackFail: true },
  { unhealthy: true, fresh: true },
  { unhealthy: true, oldStamp: "c".repeat(40) },
  { partialEnable: true },
])
  test(
    scenario("an uncertain release keeps the new assets and the recovery snapshots", options),
    async (t) => {
      const h = await fixture(t, options);
      assert.notEqual(h.result.status, 0, h.result.stderr);
      assert.match(
        h.result.stderr,
        /active release uncertain; old assets not restored; recovery snapshots retained/,
      );
      const retained = h.result.stderr.match(/snapshots retained: (\S+) (\S+)/);
      assert.ok(retained);
      assert.equal(await readFile(retained[1] + "/1", "utf8"), h.prior.get("system/" + scheduler));
      assert.equal(await readFile(retained[2] + "/unit", "utf8"), h.prior.get(assets[0]));
      assert.match(h.log, /daemon-reload/);
      if (options.activation !== "missing")
        assert.equal(
          await readlink(h.root + "/current"),
          options.activation === "before-stamp" ? h.oldRelease : h.release,
        );
      await assertNew(h);
      await assertOff(h);
      const earlierEnv = await readFile(h.root + `/deploy-env/${sha}.previous`, "utf8");
      assert.equal(earlierEnv, "PRIOR_ENV=true\n");
      await rm(retained[1], { recursive: true, force: true });
      await rm(retained[2], { recursive: true, force: true });
    },
  );

test("an uncertain release leaves its playlist timer pending and a paused one off", async (t) => {
  const unit = (job) => `festival-radar-collection-${job}.timer`;
  const failed = await fixture(t, {
    activation: "missing",
    playlistsPaused: [unit("playlists-youtube")],
  });
  const state = (job) => readFile(`${failed.dir}/state-${unit(job)}`, "utf8");
  const pending = async () =>
    (await readdir(failed.dir + "/scheduler")).filter((name) => name.includes("playlists"));
  assert.equal(failed.result.status, 9, failed.result.stderr);
  assert.match(failed.result.stderr, /active release uncertain/);
  assert.equal(await state("playlists-db"), "disabled inactive\n");
  assert.deepEqual(await pending(), ["rearm-pending-playlists-db"]);

  const next = await failed.deploy();
  assert.equal(next.result.status, 0, next.result.stderr);
  assert.equal(await state("playlists-db"), "enabled active\n");
  assert.equal(await state("playlists-youtube"), "disabled inactive\n");
  assert.match(next.result.stderr, /playlists-youtube\.timer was already off and stays off/);
  assert.deepEqual(await pending(), []);
});

test("failed cleanup retains recovery snapshots and the original failure status", async (t) => {
  const h = await fixture(t, { activation: "before", restoreFail: true });
  assert.equal(h.result.status, 9, h.result.stderr);
  assert.match(h.result.stderr, /asset cleanup failed; recovery snapshots retained/);
  assert.match(
    h.result.stderr,
    /restored: [^;]+, playlist and enrichment timers; NOT restored: ingestion scheduler\n/,
  );
  assert.equal(await readlink(h.root + "/current"), h.oldRelease);
  const backupPaths = h.result.stderr.match(/snapshots retained: (\S+) (\S+)/);
  assert.ok(backupPaths);
  assert.equal(await readFile(backupPaths[1] + "/1", "utf8"), h.prior.get("system/" + scheduler));
  assert.equal(await readFile(backupPaths[2] + "/unit", "utf8"), h.prior.get(assets[0]));
  await assertOff(h);
  await rm(backupPaths[1], { recursive: true, force: true });
  await rm(backupPaths[2], { recursive: true, force: true });
});

test("a shared directory that keeps its new owner is named as not restored", async (t) => {
  const kept = await fixture(t, { activation: "before", failChown: "shared" });
  assert.equal(kept.result.status, 9, kept.result.stderr);
  assert.match(
    kept.result.stderr,
    /production\.env, playlist and enrichment timers; NOT restored: shared directory owner\n[^]*asset cleanup failed/,
  );
});

test("uploaded files that stay make a healthy deployment fail", async (t) => {
  const undeleted = await fixture(t, { keepInputs: true });
  assert.equal(await readlink(undeleted.root + "/current"), undeleted.release);
  assert.equal(undeleted.result.status, 1, undeleted.result.stderr);
});

for (const signalAt of ["-e", "DEPLOYED_COMMIT", "CONTAINER_IMAGE_ID"])
  test(
    scenario("a signal at the start of the installer still deletes the uploaded files", signalAt),
    async (t) => {
      const h = await fixture(t, { repeat: true, signalAt });
      assert.notEqual(h.result.status, 0, signalAt);
      for (const input of ["/env", "/release.tar.gz"])
        await assert.rejects(readFile(h.dir + input), { code: "ENOENT" }, signalAt);
      await assertActiveRelease(h, sha);
    },
  );

for (const repeat of [false, true])
  test(
    scenario(
      "root keeps the release and the shared directory; www-data gets only its subdirectories",
      repeat ? "repeat" : "first",
    ),
    async (t) => {
      const h = await fixture(t, { repeat });
      assert.equal(h.result.status, 0, h.result.stderr);
      const pathsGivenTo = (owner) =>
        h.owners
          .filter((line) => line.split(/[ :]/).includes(owner))
          .flatMap((line) => line.split(" ").filter((word) => word.startsWith(h.root)));
      assert.deepEqual(
        [...new Set(pathsGivenTo("www-data"))].sort(),
        ["analytics", "collection-jobs", "ingestion", "public-health"].map(
          (name) => h.root + "/shared/" + name,
        ),
      );
      for (const owned of [h.root + "/shared", h.release])
        assert.ok(pathsGivenTo("root").includes(owned), owned);
      assert.equal((await stat(h.release + "/server.js")).mode & 0o777, 0o644);
      const unpacked = h.owners.filter((line) => /^tar .*\/releases\//.test(line));
      assert.equal(unpacked.length, 1);
      assert.match(unpacked[0], / --no-same-owner /);
      // The new copy of a repeat is already protected when it replaces the active one.
      const swap = h.owners.indexOf("swap 644");
      const ownRepeat = h.owners.indexOf(`chown -R root:root ${h.root}/releases/.repeat`);
      assert.equal(ownRepeat >= 0 && ownRepeat < swap, repeat);
      assert.deepEqual(
        h.owners
          .filter((line) => line.startsWith("setpriv --reuid=www-data --regid=www-data "))
          .map((line) => line.split("/shared/")[1]),
        [
          "ingestion/source-fetch.lock",
          "collection-jobs/playlists",
          "collection-jobs/playlists/refresh-spotify.lock",
          "collection-jobs/playlists/refresh-youtube_music.lock",
        ],
      );
    },
  );

for (const name of ["public-health", "ingestion", "collection-jobs", "analytics", "production.env"])
  test(
    scenario(
      "a symbolic link in the shared directory stops the installer before it changes anything",
      name,
    ),
    async (t) => {
      let target;
      const h = await fixture(t, {
        prepareShared: async (shared, dir) => {
          target = dir + "/root-owned";
          await mkdir(target);
          await chmod(target, 0o755);
          await rm(shared + "/" + name, { force: true });
          await symlink(target, shared + "/" + name);
        },
      });
      assert.equal(h.result.status, 4, name + h.result.stderr);
      assert.match(h.result.stderr, new RegExp(`shared ${name} must not be a symbolic link`));
      assert.equal((await stat(target)).mode & 0o777, 0o755, name);
      assert.deepEqual(await readdir(target), [], name);
      assert.equal(await readlink(h.root + "/current"), h.oldRelease);
      assert.equal(h.log, "", "The DB-due timer is not paused");
    },
  );

for (const options of [{ activation: "before" }, { unhealthy: true }, {}])
  test(
    scenario("only a failed rollout returns the shared directory to its owner", options),
    async (t) => {
      const h = await fixture(t, options);
      const failed = Object.keys(options).length > 0;
      assert.equal(h.result.status !== 0, failed, h.result.stderr);
      assert.equal(await readlink(h.root + "/current"), failed ? h.oldRelease : h.release);
      assert.equal(h.owners.includes(`chown 33:33 ${h.root}/shared`), failed);
    },
  );

async function assertJobsFollowCurrent(h) {
  for (const [job, script] of [
    ["notifications", "notifications/dispatch-production.sh"],
    ["analytics-retention", "analytics/prune-production.sh"],
  ]) {
    const unit = await readFile(h.dir + `/system/festival-radar-${job}.service`, "utf8");
    assert.ok(!unit.includes(sha), job);
    assert.ok(unit.includes(`\nExecStart=${h.root}/current/scripts/${script}\n`), job);
    assert.ok(unit.includes(`\nEnvironment=NODE_BINARY=${h.root}/current/.runtime/node\n`), job);
  }
  const backup = await readFile(h.dir + "/system/festival-radar-database-backup.service", "utf8");
  assert.match(backup, /^ExecStart=\/opt\/festival-radar\/current\/scripts\/backup\/\S+$/m);
}

for (const failure of [{ activation: "before" }, { unhealthy: true }, { refuseVhost: true }])
  test(
    scenario(
      "a failed deployment leaves no launcher, web server file or job of the failed release",
      failure,
    ),
    async (t) => {
      const h = await fixture(t, failure);
      assert.notEqual(h.result.status, 0);
      assert.doesNotMatch(h.result.stderr, /cleanup failed/);
      assert.equal(await readlink(h.root + "/current"), h.oldRelease);
      for (const file of hostFiles)
        assert.equal(await readFile(h.dir + "/" + file, "utf8"), `prior ${file}\n`);
      await assertJobsFollowCurrent(h);
      if (!failure.activation)
        assert.match(h.log, /restart festival-radar\n#![^]*restart festival-radar\nprior libexec/);
      const webServerReads = h.log.match(/^(ProxyPreserveHost|prior vhosts).*$/gm);
      assert.match(webServerReads.at(-1), /^prior/, "The web server reads the prior files again");
    },
  );

test("a failed deployment creates no web server files that did not exist", async (t) => {
  const none = await fixture(t, { unhealthy: true, noHostFiles: true });
  assert.equal(none.result.status, 1, none.result.stderr);
  for (const file of hostFiles)
    await assert.rejects(readFile(none.dir + "/" + file), { code: "ENOENT" }, file);
});

test("an uncertain release keeps its web server files and the prior copies", async (t) => {
  const uncertain = await fixture(t, { activation: "after" });
  const [, kept] = uncertain.result.stderr.match(/snapshots retained: (\S+)/);
  for (const file of hostFiles) {
    assert.doesNotMatch(await readFile(uncertain.dir + "/" + file, "utf8"), /^prior/);
    assert.equal(await readFile(`${kept}/${path.basename(file)}`, "utf8"), `prior ${file}\n`);
  }
});

async function assertNewHostFiles(h) {
  const [launcher, ...vhosts] = await Promise.all(
    hostFiles.map((file) => readFile(h.dir + "/" + file, "utf8")),
  );
  assert.equal(launcher, "#!/bin/bash\nexit 0\n");
  for (const vhost of vhosts) assert.match(vhost, /http:\/\/127\.0\.0\.1:3100/);
  await assertJobsFollowCurrent(h);
}

test("a first deployment installs the launcher and the web server files", async (t) => {
  const fresh = await fixture(t, { fresh: true });
  assert.equal(fresh.result.status, 0, fresh.result.stderr);
  await assertNewHostFiles(fresh);
});

test("a healthy deployment keeps its launcher and web server files when its repeat fails", async (t) => {
  const first = await fixture(t);
  const failedRepeat = await first.deploy({ unhealthy: true });
  assert.deepEqual([first.result.status, failedRepeat.result.status], [0, 1]);
  const reloads = failedRepeat.log.match(/^ProxyPreserveHost On$/gm);
  assert.equal(reloads.length, 2, "Unchanged web server files are not read again after a failure");
  await assertNewHostFiles(first);
});

test("installed private calendar proxy excludes token queries from logs and caches", async (t) => {
  const h = await fixture(t);
  assert.equal(h.result.status, 0, h.result.stderr);
  const nginx = await readFile(h.dir + "/vhosts/loudweekend.eu/conf/vhost_nginx.conf", "utf8");
  for (const route of ["/api/calendar/feed", "/api/calendar/feed/"]) {
    const start = nginx.indexOf(`location = ${route} {`);
    assert.ok(start >= 0, `Missing private calendar location: ${route}`);
    const block = nginx.slice(start, nginx.indexOf("\n}", start) + 2);
    assert.match(block, /access_log off;/);
    assert.match(block, /error_log \/dev\/null;/);
    assert.match(block, /proxy_cache off;/);
    assert.match(block, /proxy_pass http:\/\/127\.0\.0\.1:3100;/);
    assert.match(block, /proxy_hide_header Cache-Control;/);
    assert.match(block, /add_header Cache-Control "private, no-store" always;/);
    assert.match(block, /add_header Referrer-Policy "no-referrer" always;/);
    assert.match(block, /proxy_set_header X-Real-IP "";/);
    assert.match(block, /proxy_set_header X-Forwarded-For "";/);
  }
  assert.ok(nginx.includes("/api/analytics/page-view/"), "Keep existing analytics protection");
});

test("rejects a bad container checksum before Docker, migration or release mutation", async (t) => {
  const h = await fixture(t, { badChecksum: true });
  assert.equal(h.result.status, 1, h.result.stderr);
  await assert.rejects(readFile(h.dir + "/docker.log"), { code: "ENOENT" });
  await assert.rejects(readFile(h.release + "/DEPLOYED_COMMIT"), { code: "ENOENT" });
  assert.equal(h.log, "");
  assert.equal(await readFile(h.oldRelease + "/DEPLOYED_COMMIT", "utf8"), oldSha);
  assert.equal(await readFile(h.root + "/shared/production.env", "utf8"), "PRIOR_ENV=true\n");
});
