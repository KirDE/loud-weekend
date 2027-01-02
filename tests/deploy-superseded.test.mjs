import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const [workflow, upgrade] = await Promise.all(
  [".github/workflows/deploy.yml", "scripts/deploy/upgrade-deployment-assets"].map((file) =>
    readFile(file, "utf8"),
  ),
);

const moveMain = "git -C ../origin merge --quiet next";

function git(cwd, ...args) {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
  const result = spawnSync("git", [...identity, ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/**
 * Runs the workflow steps after the build against a main branch that moved from `older` to `newer`.
 * The ssh stub runs the real head check of the server; scp and the other remote commands are recorded.
 * The gh stub answers with one state of `quality` after the other; `merge` moves main during a pause.
 * `meanwhile` runs in the checkout while the server waits for its lock.
 */
async function deploy(t, name, options = {}) {
  const {
    readable = true,
    meanwhile = "",
    quality = ["success"],
    merge = false,
    skipQuality = "",
  } = options;
  const root = await mkdtemp(path.join(os.tmpdir(), "deploy-superseded-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [origin, checkout, bin] = ["origin", "checkout", "bin"].map((part) =>
    path.join(root, part),
  );
  const commit = (message) => {
    git(origin, "commit", "--quiet", "--allow-empty", "-m", message);
    return git(origin, "rev-parse", "HEAD");
  };
  git(root, "init", "--quiet", "--initial-branch=main", origin);
  const older = commit("older");
  git(origin, "switch", "--quiet", "--create", "other");
  const other = commit("never on main");
  git(origin, "switch", "--quiet", "main");
  git(root, "clone", "--quiet", origin, checkout);
  const newer = commit("newer");
  const sha = { older, other, newer }[name];
  git(checkout, "fetch", "--quiet", "origin", sha);
  git(origin, "switch", "--quiet", "--create", "next");
  commit("newest");
  git(origin, "switch", "--quiet", "main");
  if (!readable) git(checkout, "remote", "remove", "origin");

  await symlink(path.resolve("scripts"), path.join(checkout, "scripts"));
  await writeFile(
    path.join(root, "server-check"),
    upgrade.split("\nfor asset in")[0].replace("/run/", `${root}/`),
  );
  await writeFile(path.join(root, "calls"), "");
  await writeFile(path.join(root, "quality"), quality.map((state) => `${state}\n`).join(""));
  await mkdir(bin);
  const stubs = {
    ssh: `echo "ssh $*" >> "${root}/calls"
if [[ "$*" == *upgrade-deployment-assets* ]]; then
  ${meanwhile}
  SUDO_USER=festival-radar-deploy exec bash "${root}/server-check" "\${!#}"
fi`,
    scp: `echo "scp $*" >> "${root}/calls"`,
    gh: `[[ "$*" == "run list --workflow quality.yml --branch main --commit ${sha} "* ]] || exit 2
state="$(head -n 1 "${root}/quality")"
sed -i 1d "${root}/quality"
[[ "$state" != unreachable ]] && echo "$state"`,
    sleep: merge
      ? `git -C "${origin}" -c user.name=Test -c user.email=test@example.test commit --allow-empty -m next`
      : ":",
    curl: `echo "curl $*" >> "${root}/calls"
case "$*" in
  *api.github.com*) printf '{"sha":"%s"}' "$(git -C "${origin}" rev-parse main)" > "\${!#}" ;;
  *--write-out*) echo 401 ;;
  *) echo '{"commit":"${sha}","database":"ok","catalog":"database"} application/json Loud Weekend' ;;
esac`,
  };
  for (const [command, body] of Object.entries(stubs))
    await writeFile(path.join(bin, command), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });

  const [job] = workflow.split("\njobs:\n")[1].split(/\n(?= {2}\S)/);
  const steps = job.split("\n      - ").slice(1);
  const build = steps.findIndex((step) => step.startsWith("name: Build and package production"));
  assert.notEqual(build, -1);
  const outputs = {};
  let status = 0;
  let log = "";
  for (const step of steps.slice(build + 1)) {
    const [, settings, script] = step.match(/^([\s\S]*?)\n +run: (?:\|\n)?([\s\S]*)$/);
    const conditions = settings.match(/^ +if: (.*)$/m)?.[1].split(" && ") ?? [];
    if (conditions.some((part) => outputs[part.match(/^steps\.(\S+) != 'true'$/)[1]] === "true"))
      continue;
    await writeFile(path.join(root, "output"), "");
    const variables = [...settings.matchAll(/^ +([A-Z][A-Z0-9_]*): /gm)];
    const result = spawnSync("bash", ["-ec", script.replace(/^ {10}/gm, "")], {
      cwd: checkout,
      encoding: "utf8",
      env: {
        ...Object.fromEntries(variables.map(([, variable]) => [variable, "test"])),
        SKIP_QUALITY: skipQuality,
        DATABASE_PORT: "",
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        GITHUB_OUTPUT: path.join(root, "output"),
        GITHUB_SHA: sha,
      },
    });
    log += result.stdout + result.stderr;
    status = result.status;
    if (status !== 0) break;
    const id = settings.match(/^ +id: (\S+)$/m)?.[1];
    for (const line of (await readFile(path.join(root, "output"), "utf8")).split("\n")) {
      const [key, value] = line.split("=");
      if (key) outputs[`${id}.outputs.${key}`] = value;
    }
  }
  const head = git(origin, "rev-parse", "main");
  // The job output that later jobs read.
  const superseded = job
    .match(/^ {6}superseded: \$\{\{ (.*) \}\}$/m)[1]
    .split(" || ")
    .some((name) => outputs[name.replace(/^steps\./, "")] === "true");
  const calls = await readFile(path.join(root, "calls"), "utf8");
  return { status, log, calls, sha, head, superseded };
}

test("a commit that main has moved past ends without a failure and uploads nothing", async (t) => {
  const { status, log, calls, sha, head, superseded } = await deploy(t, "older");
  assert.equal(status, 0, log);
  assert.equal(superseded, true);
  assert.equal(calls, "");
  assert.match(log, new RegExp(`^::notice .*did not deploy ${sha}.*${head}`, "m"));
});

test("a commit that main moves past while the server waits is not deployed either", async (t) => {
  const { status, log, calls, sha, head, superseded } = await deploy(t, "newer", {
    meanwhile: moveMain,
  });
  assert.equal(status, 0, log);
  assert.equal(superseded, true);
  assert.match(log, /commit is not the current main head/);
  assert.match(log, new RegExp(`^::notice .*did not deploy ${sha}.*${head}`, "m"));
  assert.doesNotMatch(calls, /^scp|activate-release|loudweekend\.eu/m);
});

test("the head of main is still uploaded, activated and verified", async (t) => {
  const { status, log, calls, sha, superseded } = await deploy(t, "newer");
  assert.equal(status, 0, log);
  assert.equal(superseded, false);
  assert.match(calls, new RegExp(`scp release.tar.gz .*${sha}`));
  assert.match(calls, new RegExp(`activate-release ${sha}`));
  assert.match(calls, /loudweekend\.eu/);
  assert.doesNotMatch(log, /::notice/);
});

test("the server refuses the commit when the workflow cannot call it outdated", async (t) => {
  for (const [name, options] of [
    ["older", { readable: false }],
    ["other", {}],
    ["other", { meanwhile: moveMain }],
    ["newer", { meanwhile: `${moveMain}; git remote remove origin` }],
  ]) {
    const { status, log, calls } = await deploy(t, name, options);
    assert.equal(status, 4, log);
    assert.match(log, /commit is not the current main head/);
    assert.doesNotMatch(log, /::notice/);
    assert.doesNotMatch(calls, /^scp/m);
  }
});

test("another failure of the asset upgrade stays a failure after main has moved", async (t) => {
  const { status, log, calls } = await deploy(t, "newer", { meanwhile: `${moveMain}; exit 5` });
  assert.equal(status, 5, log);
  assert.doesNotMatch(log, /::notice/);
  assert.doesNotMatch(calls, /^scp/m);
});

test("a commit without a successful Quality run on main uploads nothing", async (t) => {
  for (const state of ["failure", "cancelled", "timed_out", "skipped", ""]) {
    const { status, log, calls, sha } = await deploy(t, "newer", { quality: [state] });
    assert.equal(status, 1, `${state}: ${log}`);
    assert.equal(calls, "");
    assert.match(log, new RegExp(`^::error .*${sha} on main: ${state || "no run"}$`, "m"));
  }
});

test("the upload waits for the end of a running or unreadable Quality run", async (t) => {
  const running = ["queued", "unreachable", "in_progress"];
  const failed = await deploy(t, "newer", { quality: [...running, "failure"] });
  assert.equal(failed.status, 1, failed.log);
  assert.equal(failed.calls, "");
  const passed = await deploy(t, "newer", { quality: [...running, "success"] });
  assert.equal(passed.status, 0, passed.log);
  assert.match(passed.calls, new RegExp(`activate-release ${passed.sha}`));
  assert.match(workflow, /\npermissions:\n {2}actions: read\n/);
});

test("a newer main commit ends the wait, also when its Quality run was cancelled", async (t) => {
  const quality = ["in_progress", "cancelled"];
  const { status, log, calls, sha } = await deploy(t, "newer", { quality, merge: true });
  assert.equal(status, 0, log);
  assert.equal(calls, "");
  assert.match(log, new RegExp(`^::notice .*did not deploy ${sha}`, "m"));
});

test("only a manual run that asks for it skips Quality, and the server still checks main", async (t) => {
  assert.match(workflow, /SKIP_QUALITY: \$\{\{ inputs\.skip_quality \}\}/);
  assert.match(workflow, /skip_quality:\n.*\n {8}type: boolean\n {8}default: false\n/);
  const options = { quality: ["failure"], skipQuality: "true" };
  const { status, log, calls, sha } = await deploy(t, "newer", options);
  assert.equal(status, 0, log);
  assert.match(calls, new RegExp(`activate-release ${sha}`));
  assert.match(log, new RegExp(`^::warning .*${sha}`, "m"));
  const other = await deploy(t, "other", options);
  assert.equal(other.status, 4, other.log);
});

test("only the original repository deploys to production", () => {
  assert.match(workflow, /\n {2}deploy:\n {4}if: github\.repository == 'KirDE\/loud-weekend'\n/);
});
