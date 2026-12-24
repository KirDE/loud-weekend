import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import test from "node:test";

const sha = "a".repeat(40),
  olderSha = "b".repeat(40),
  newerSha = "c".repeat(40);

// Run a root wrapper with local paths. One waiting step takes 0.1 instead of 100 seconds.
async function fixture(t, { installerStatus = 0 } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "deployment-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const incoming = dir + "/deploy/incoming";
  for (const name of [incoming, dir + "/libexec", dir + "/bin"])
    await mkdir(name, { recursive: true });
  await writeFile(
    dir + "/libexec/install-release.sh",
    `#!/bin/bash\necho "installed $$" >> ${dir}/log\nrm -f "$1" "$3"\nexit ${installerStatus}\n`,
    { mode: 0o755 },
  );
  await writeFile(dir + "/libexec/start-db-due", "#!/bin/bash\nflock -n 9 || exit 5\n", {
    mode: 0o755,
  });
  await writeFile(
    dir + "/bin/curl",
    `#!/bin/bash
echo "curl" >> ${dir}/log
while (( $# )); do if [[ "$1" == --output ]]; then output="$2"; fi; shift; done
if [[ "$output" == *main.json ]]; then echo '{"sha": "${sha}"}'; else echo true; fi > "$output"
`,
    { mode: 0o755 },
  );
  await writeFile(
    dir + "/bin/install",
    '#!/bin/bash\n[[ "$1" == -d ]] || /usr/bin/cp "${@: -2}"\n',
    { mode: 0o755 },
  );
  for (const name of ["activate-release", "upgrade-deployment-assets"])
    await writeFile(
      dir + "/" + name,
      (await readFile("scripts/deploy/" + name, "utf8"))
        .replaceAll("/run/festival-radar-activation.lock", dir + "/lock")
        .replaceAll("/var/lib/festival-radar-deploy", dir + "/deploy")
        .replaceAll("/usr/local/libexec/festival-radar", dir + "/libexec")
        .replace('deploy_user="festival-radar-deploy"', `deploy_user="${userInfo().username}"`)
        .replace("flock -w 100 9", "flock -w 0.1 9"),
    );
  const upload = async (commit, ageSeconds = 0) => {
    for (const suffix of [".tar.gz", ".env"]) {
      const file = path.join(incoming, commit + suffix);
      await writeFile(file, "input");
      const time = Date.now() / 1000 - ageSeconds;
      await utimes(file, time, time);
    }
  };
  const run = (name, args = [sha], { caller = userInfo().username, onMessage = () => {} } = {}) =>
    new Promise((resolve) => {
      const child = spawn("bash", [dir + "/" + name, ...args], {
        env: { ...process.env, PATH: dir + "/bin:" + process.env.PATH, SUDO_USER: caller },
      });
      let stderr = "";
      child.stderr.on("data", (data) => (stderr += data));
      child.stderr.once("data", onMessage);
      child.on("close", (status) => resolve({ status, stderr, pid: child.pid }));
    });
  // Hold the lock like a tick, until the holder is told to finish.
  const tick = async () => {
    const holder = spawn("flock", [dir + "/lock", "bash", "-c", "echo held; read"]);
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    const finish = () =>
      new Promise((resolve) => {
        holder.once("close", resolve);
        holder.stdin.end();
      });
    t.after(() => holder.kill());
    return finish;
  };
  const log = () => readFile(dir + "/log", "utf8").catch(() => "");
  return { incoming, upload, run, tick, log };
}

for (const name of ["upgrade-deployment-assets", "activate-release"]) {
  test(`${name} waits for a running tick and then completes`, async (t) => {
    const h = await fixture(t);
    await h.upload(sha);
    const finish = await h.tick();
    let running;
    await new Promise((resolve) => (running = h.run(name, [sha], { onMessage: resolve })));
    assert.equal(await h.log(), "");
    await finish();
    const result = await running;
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /still running after 100 seconds; waiting up to 1400 seconds/);
    assert.notEqual(await h.log(), "");
  });

  test(`${name} gives up after the limit with a clear message`, async (t) => {
    const h = await fixture(t);
    await h.upload(sha);
    await h.tick();
    const result = await h.run(name);
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /still running after 1400 seconds; start the deployment again/);
    assert.equal(await h.log(), "");
  });
}

test("health commands refuse a busy lock at once and leave deployment inputs alone", async (t) => {
  const h = await fixture(t);
  await h.upload(sha);
  const finish = await h.tick();
  const refused = await h.run("activate-release", [sha, "due-health"]);
  assert.equal(refused.status, 5);
  assert.equal(refused.stderr, "activation or source operation already running\n");
  await finish();
  assert.equal((await h.run("activate-release", [sha, "due-health"])).status, 0);
  assert.equal((await readdir(h.incoming)).length, 2);
});

test("no input file remains after a refused, failed or successful activation", async (t) => {
  const busy = await fixture(t);
  await busy.upload(sha);
  await busy.tick();
  assert.equal((await busy.run("activate-release")).status, 5);
  assert.deepEqual(await readdir(busy.incoming), []);

  const incomplete = await fixture(t);
  await incomplete.upload(sha);
  await rm(path.join(incomplete.incoming, sha + ".tar.gz"));
  await incomplete.tick();
  const missing = await incomplete.run("activate-release");
  assert.equal(missing.status, 4);
  assert.match(missing.stderr, /missing regular deployment input/);
  assert.deepEqual(await readdir(incomplete.incoming), []);

  for (const installerStatus of [0, 7]) {
    const h = await fixture(t, { installerStatus });
    await h.upload(olderSha, 3600);
    await h.upload(sha, 60);
    await h.upload(newerSha);
    await writeFile(path.join(h.incoming, "notes.txt"), "not a deployment input");
    const result = await h.run("activate-release");
    assert.equal(result.status, installerStatus);
    // A signal to the wrapper must reach the installer and its exit handler.
    assert.equal(await h.log(), `installed ${result.pid}\n`);
    assert.deepEqual((await readdir(h.incoming)).sort(), [
      newerSha + ".env",
      newerSha + ".tar.gz",
      "notes.txt",
    ]);
  }

  const stranger = await fixture(t);
  await stranger.upload(sha);
  assert.equal((await stranger.run("activate-release", [sha], { caller: "somebody" })).status, 3);
  assert.equal((await readdir(stranger.incoming)).length, 2);
});
