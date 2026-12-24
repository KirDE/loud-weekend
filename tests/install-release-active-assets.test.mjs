import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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

// Run the whole installer, including real archive extraction, asset snapshots,
// symlink transitions and EXIT trap. All privileged paths are mapped into /tmp;
// systemctl, runtime/migrations, HTTP and ownership commands are local stubs.
async function fixture(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "install-active-assets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = dir + "/app",
    oldRelease = root + "/releases/" + oldSha;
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
  if (!options.fresh) {
    await writeFile(oldRelease + "/DEPLOYED_COMMIT", options.oldStamp || oldSha);
    await symlink(oldRelease, root + "/current");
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
  await writeFile(stage + "/scripts/deploy/run-web-release", "#!/bin/bash\nexit 0\n");
  await writeFile(stage + "/.runtime/npm/bin/npm-cli.js", "// unused");
  await writeFile(
    stage + "/.runtime/node",
    '#!/bin/bash\nif [[ "$1" == -e ]]; then exec "$NODE_BIN" "$@"; fi\nexit 0\n',
    { mode: 0o755 },
  );
  for (const name of [
    "db-due-assets.sh",
    "db-due-scheduler-assets.sh",
    "start-db-due",
    "db-due-scheduler",
    "check-db-due-tick-ready",
  ])
    await writeFile(
      stage + "/scripts/deploy/" + name,
      mapped(await readFile("scripts/deploy/" + name, "utf8")),
      { mode: 0o755 },
    );
  await writeFile(
    stage + "/scripts/deploy/provider-timers.sh",
    "pause_provider_timers() { :; }; install_provider_timers() { :; }\n",
  );
  await writeFile(stage + "/scripts/deploy/check-python-release.sh", "#!/bin/bash\nexit 0\n");
  await writeFile(
    stage + "/scripts/deploy/reconfigure-webserver.sh",
    `#!/bin/bash
cat "$FIXTURE/vhosts/$1/conf/vhost.conf" | head -n 1 >> "$FIXTURE/log"
grep -q '^${options.refuseVhost ? "prior" : ""}' "$FIXTURE/vhosts/$1/conf/vhost.conf"
`,
  );
  const stubs = {
    docker: `#!/bin/bash
printf '%s\\n' "$1" >> "$FIXTURE/docker.log"
case "$1" in
 load|run) exit 0 ;;
 image)
   if [[ "$*" == *org.opencontainers.image.revision* ]]; then echo "${sha}"; else echo "sha256:${"c".repeat(64)}"; fi ;;
 *) exit 2 ;;
esac
`,
    install: `#!/bin/bash
printf 'install %s\\n' "$*" >> "$FIXTURE/owners"
args=()
while (( $# )); do case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
exec /usr/bin/install "\${args[@]}"
`,
    chown: `#!/bin/bash
printf 'chown %s\\n' "$*" >> "$FIXTURE/owners"
[[ "$FAIL_CHOWN" != true ]]
`,
    setpriv: `#!/bin/bash
while [[ "$1" == --* ]]; do shift; done
exec "$@"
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
  is-enabled) if [[ -f "$FIXTURE/state-$unit" ]]; then cut -d ' ' -f1 "$FIXTURE/state-$unit"; else echo disabled; fi ;;
  is-active) if [[ -f "$FIXTURE/state-$unit" ]]; then cut -d ' ' -f2 "$FIXTURE/state-$unit"; else echo inactive; fi ;;
  disable) echo 'disabled inactive' > "$FIXTURE/state-$unit" ;;
  enable) echo 'enabled active' > "$FIXTURE/state-$unit"
    if [[ "$unit" == festival-radar-db-due.timer && "$PARTIAL_ENABLE" == true ]]; then exit 7; fi ;;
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
    const result = spawnSync("bash", [dir + "/installer", archive, sha, dir + "/env"], {
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        PATH: dir + "/bin:" + process.env.PATH,
        FIXTURE: dir,
        NODE_BIN: process.execPath,
        NEW_RELEASE: release,
        OLD_RELEASE: oldRelease,
        NEW_SHA: sha,
        HEALTH_SHA: options.unhealthy ? oldSha : sha,
        FAIL_CHOWN: String(!!options.failChown),
        ACTIVATION: options.activation || "",
        ROLLBACK_FAIL: String(!!options.rollbackFail),
        RESTORE_FAIL: String(!!options.restoreFail),
        PARTIAL_ENABLE: String(!!options.partialEnable),
        NEW_FAILED_UNIT: options.newFailedUnit || "",
      },
    });
    const log = await readFile(dir + "/log", "utf8").catch(() => {
      if (options.badChecksum || options.prepareShared) return "";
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
async function assertOff(h) {
  assert.equal(await readFile(h.dir + "/state-" + timer, "utf8"), "disabled inactive\n");
  assert.doesNotMatch(h.log, /reset-failed/);
}

test("rearm clears old failed units but preserves a paused timer and its diagnostics", async (t) => {
  const armed = await fixture(t, { oldFailures: true });
  assert.equal(armed.result.status, 0, armed.result.stderr);
  assert.equal(await readlink(armed.root + "/current"), armed.release);
  await assertNew(armed);
  const beforeLoad = armed.log.split("daemon-reload")[0];
  for (const unit of [scheduler, tick]) {
    assert.ok(beforeLoad.includes(`reset-failed ${unit}\n`));
    assert.equal(await readFile(armed.dir + "/state-" + unit, "utf8"), "disabled inactive\n");
  }
  assert.equal(await readFile(armed.dir + "/state-" + timer, "utf8"), "enabled active\n");

  const paused = await fixture(t, { paused: true, oldFailures: true });
  assert.equal(paused.result.status, 0, paused.result.stderr);
  await assertNew(paused);
  await assertOff(paused);
  for (const unit of [scheduler, tick])
    assert.equal(await readFile(paused.dir + "/state-" + unit, "utf8"), "disabled failed\n");
});

test("a new failed scheduler or tick refuses rearm and keeps new pinned assets", async (t) => {
  for (const failedUnit of [scheduler, tick, "both"]) {
    const h = await fixture(t, { newFailedUnit: failedUnit });
    assert.equal(h.result.status, 6, h.result.stderr);
    assert.match(h.result.stderr, /rearm state ambiguous/);
    assert.equal(await readlink(h.root + "/current"), h.release);
    await assertNew(h);
    await assertOff(h);
    assert.doesNotMatch(h.log, /enable --now festival-radar-db-due.timer/);
    for (const unit of failedUnit === "both" ? [scheduler, tick] : [failedUnit])
      assert.equal(await readFile(h.dir + "/state-" + unit, "utf8"), "disabled failed\n");
  }
});

test("real failed-health rollback selects prior stamped release, environment and exact asset snapshot", async (t) => {
  const h = await fixture(t, { unhealthy: true, newFailedUnit: "both" });
  assert.equal(h.result.status, 1, h.result.stderr);
  assert.match(h.result.stderr, /previous release restored/);
  assert.equal(await readlink(h.root + "/current"), h.oldRelease);
  for (const asset of assets)
    assert.equal(await readFile(h.dir + "/" + asset, "utf8"), h.prior.get(asset));
  assert.equal(await readFile(h.root + "/shared/production.env", "utf8"), "PRIOR_ENV=true\n");
  await assertOff(h);
  assert.doesNotMatch(h.log, /enable --now festival-radar-db-due.timer/);
});

test("a failed deployment only postpones ingestion until the next healthy one", async (t) => {
  for (const [failure, status] of [
    [{ activation: "before" }, 9],
    [{ unhealthy: true }, 1],
    [{ newFailedUnit: tick }, 6],
  ]) {
    const failed = await fixture(t, failure);
    assert.equal(failed.result.status, status, failed.result.stderr);
    await assertOff(failed);

    const next = await failed.deploy();
    assert.equal(next.result.status, 0, next.result.stderr);
    assert.equal(await readFile(next.dir + "/state-" + timer, "utf8"), "enabled active\n");
    assert.match(failed.result.stderr, /ingestion timer stays off until the next successful/);
    assert.doesNotMatch(next.result.stderr, /ingestion timer/);
  }
});

test("an operator pause survives after a rearm and after a failed deployment", async (t) => {
  const rearmed = await fixture(t);
  assert.equal(rearmed.result.status, 0, rearmed.result.stderr);
  await writeFile(rearmed.dir + "/state-" + timer, "disabled inactive\n");
  const failed = await fixture(t, { activation: "before" });
  assert.equal(failed.result.status, 9, failed.result.stderr);
  await rm(failed.dir + "/scheduler/rearm-pending");
  const pausedBefore = await fixture(t, { paused: true, activation: "before" });
  assert.equal(pausedBefore.result.status, 9, pausedBefore.result.stderr);
  assert.doesNotMatch(pausedBefore.result.stderr, /ingestion timer/);
  for (const paused of [rearmed, failed, pausedBefore]) {
    const next = await paused.deploy();
    assert.equal(next.result.status, 0, next.result.stderr);
    await assertOff(next);
    assert.match(next.result.stderr, /ingestion timer was already off and stays off/);
  }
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

test("activation and rollback transition failures decide restoration from actual stamped current", async (t) => {
  const before = await fixture(t, { activation: "before" });
  assert.equal(before.result.status, 9, before.result.stderr);
  assert.equal(await readlink(before.root + "/current"), before.oldRelease);
  for (const asset of assets)
    assert.equal(await readFile(before.dir + "/" + asset, "utf8"), before.prior.get(asset));
  await assertOff(before);
  for (const options of [
    { activation: "after" },
    { activation: "missing" },
    { activation: "stamp" },
    { activation: "before-stamp" },
    { failChown: true },
    { unhealthy: true, rollbackFail: true },
    { unhealthy: true, fresh: true },
    { unhealthy: true, oldStamp: "c".repeat(40) },
    { partialEnable: true },
  ]) {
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
    await rm(retained[1], { recursive: true, force: true });
    await rm(retained[2], { recursive: true, force: true });
  }
});

test("failed cleanup retains recovery snapshots and the original failure status", async (t) => {
  const h = await fixture(t, { activation: "before", restoreFail: true });
  assert.equal(h.result.status, 9, h.result.stderr);
  assert.match(h.result.stderr, /asset cleanup failed; recovery snapshots retained/);
  assert.equal(await readlink(h.root + "/current"), h.oldRelease);
  const backupPaths = h.result.stderr.match(/snapshots retained: (\S+) (\S+)/);
  assert.ok(backupPaths);
  assert.equal(await readFile(backupPaths[1] + "/1", "utf8"), h.prior.get("system/" + scheduler));
  assert.equal(await readFile(backupPaths[2] + "/unit", "utf8"), h.prior.get(assets[0]));
  await assertOff(h);
  await rm(backupPaths[1], { recursive: true, force: true });
  await rm(backupPaths[2], { recursive: true, force: true });
});

test("root keeps the release and the shared directory; www-data gets only its subdirectories", async (t) => {
  const h = await fixture(t);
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
});

test("a symbolic link in the shared directory stops the installer before it changes anything", async (t) => {
  for (const name of [
    "public-health",
    "ingestion",
    "collection-jobs",
    "analytics",
    "production.env",
  ]) {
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
  }
});

test("a failed rollout returns the shared directory to the prior release's owner", async (t) => {
  const handedBack = (h) => h.owners.includes(`chown ${owner} ${h.root}/shared`);
  const owner = `${process.getuid()}:${process.getgid()}`;
  for (const options of [{ activation: "before" }, { unhealthy: true }]) {
    const h = await fixture(t, options);
    assert.notEqual(h.result.status, 0);
    assert.equal(await readlink(h.root + "/current"), h.oldRelease);
    assert.ok(handedBack(h), JSON.stringify(options));
  }
  assert.ok(!handedBack(await fixture(t)));
});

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
}

test("a failed deployment leaves no launcher, web server file or job of the failed release", async (t) => {
  for (const failure of [{ activation: "before" }, { unhealthy: true }, { refuseVhost: true }]) {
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
  }

  const none = await fixture(t, { unhealthy: true, noHostFiles: true });
  assert.equal(none.result.status, 1, none.result.stderr);
  for (const file of hostFiles)
    await assert.rejects(readFile(none.dir + "/" + file), { code: "ENOENT" }, file);

  const uncertain = await fixture(t, { activation: "after" });
  const [, kept] = uncertain.result.stderr.match(/snapshots retained: (\S+)/);
  for (const file of hostFiles) {
    assert.doesNotMatch(await readFile(uncertain.dir + "/" + file, "utf8"), /^prior/);
    assert.equal(await readFile(`${kept}/${path.basename(file)}`, "utf8"), `prior ${file}\n`);
  }
});

test("a healthy deployment and a repeat of it keep the new launcher and web server files", async (t) => {
  const first = await fixture(t);
  const repeat = await first.deploy();
  const failedRepeat = await first.deploy({ unhealthy: true });
  const fresh = await fixture(t, { fresh: true });
  assert.deepEqual(
    [first, repeat, failedRepeat, fresh].map((h) => h.result.status),
    [0, 0, 1, 0],
  );
  const reloads = failedRepeat.log.match(/^ProxyPreserveHost On$/gm);
  assert.equal(reloads.length, 3, "Unchanged web server files are not read again after a failure");
  for (const h of [first, fresh]) {
    const [launcher, ...vhosts] = await Promise.all(
      hostFiles.map((file) => readFile(h.dir + "/" + file, "utf8")),
    );
    assert.equal(launcher, "#!/bin/bash\nexit 0\n");
    for (const vhost of vhosts) assert.match(vhost, /http:\/\/127\.0\.0\.1:3100/);
    await assertJobsFollowCurrent(h);
  }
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
