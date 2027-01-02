import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const [workflow, launcher] = await Promise.all(
  [".github/workflows/deploy.yml", "scripts/deploy/run-web-release"].map((file) =>
    readFile(file, "utf8"),
  ),
);

/** Runs the real deploy step and launcher; a docker stub prints the variables the container gets. */
async function containerEnvironment(t, variables) {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-environment-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const commit = "a".repeat(40);
  const image = `sha256:${"b".repeat(64)}`;
  const release = path.join(root, "releases", commit);
  await mkdir(release, { recursive: true });
  await symlink(release, path.join(root, "current"));
  await writeFile(path.join(release, "DEPLOYED_COMMIT"), `${commit}\n`);
  await writeFile(path.join(release, "CONTAINER_IMAGE_ID"), `${image}\n`);
  await writeFile(
    path.join(root, "docker"),
    `#!/bin/bash
if [[ "$1" == image ]]; then echo ${image}; exit; fi
while (( $# )); do
  if [[ "$1" == --env ]]; then printf '%s=%s\\n' "$2" "\${!2}"; fi
  shift
done
`,
    { mode: 0o755 },
  );
  await writeFile(
    path.join(root, "launcher"),
    launcher
      .replaceAll("/opt/festival-radar", root)
      .replaceAll("/usr/bin/docker", path.join(root, "docker")),
  );

  const step = workflow
    .split("- name: Create protected runtime environment\n")[1]
    .split("\n      - name:")[0];
  const [settings, script] = step.split("run: |\n");
  const env = { PATH: process.env.PATH, GITHUB_SHA: commit };
  for (const [, name, kind, setting, fallback = ""] of settings.matchAll(
    /(\w+): \$\{\{ (vars|secrets)\.(\w+)(?: \|\| '([^']*)')? \}\}/g,
  ))
    env[name] = variables[setting] || (kind === "secrets" ? "test-secret" : fallback);
  await run("bash", ["-ec", script], { cwd: root, env });
  const { stdout } = await run("bash", ["-ec", "set -a; . ./production.env; exec bash launcher"], {
    cwd: root,
    env: { PATH: process.env.PATH },
  });
  return Object.fromEntries(
    stdout
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/s, 2)),
  );
}

test("optional features reach the web container and stay off by default", async (t) => {
  const flags = ({ CALENDAR_SUBSCRIPTIONS_ENABLED, PRODUCT_EVENTS_ENABLED }) => ({
    CALENDAR_SUBSCRIPTIONS_ENABLED,
    PRODUCT_EVENTS_ENABLED,
  });
  const off = { CALENDAR_SUBSCRIPTIONS_ENABLED: "0", PRODUCT_EVENTS_ENABLED: "false" };
  const on = { CALENDAR_SUBSCRIPTIONS_ENABLED: "1", PRODUCT_EVENTS_ENABLED: "true" };
  assert.deepEqual(flags(await containerEnvironment(t, {})), off);
  assert.deepEqual(flags(await containerEnvironment(t, on)), on);
  assert.match(
    workflow.split("- run: npm run build\n")[1].split("\n      - name:")[0],
    /NEXT_PUBLIC_PRODUCT_EVENTS_ENABLED: \$\{\{ vars\.NEXT_PUBLIC_PRODUCT_EVENTS_ENABLED \|\| 'false' \}\}/,
  );
});

test("every variable the application reads reaches the container or is exempt", async (t) => {
  const exempt = {
    APP_ROOT: "defaults to the production path",
    DATABASE_BACKUP_STATE_FILE: "defaults to the production path",
    IMPORT_EVENTS_KNOWN_HOSTS: "sent as IMPORT_EVENTS_KNOWN_HOSTS_B64",
    LANG: "optional locale of a child process",
    LEGAL_NOTICES_JSON: "sent as LEGAL_NOTICES_JSON_B64",
    NEXT_PUBLIC_BASE_PATH: "fixed at build time",
    NEXT_PUBLIC_PRODUCT_EVENTS_ENABLED: "fixed at build time",
    NODE_ENV: "set by the systemd unit",
    PATH: "set by the image",
    PLAYLIST_PYTHON: "defaults to the Python of the image",
    SPOTIFY_ACCOUNTS_URL: "test override",
    SPOTIFY_API_URL: "test override",
    SUBMISSION_HASH_SALT: "falls back to AUTH_SECRET",
  };
  const variables = Object.fromEntries(
    [...workflow.matchAll(/vars\.(\w+)/g)].map(([, name]) => [name, "true"]),
  );
  const database = { DATABASE_PORT: "5433", DATABASE_URL: "postgresql://app:test@127.0.0.1/site" };
  const available = await containerEnvironment(t, { ...variables, ...database });
  const read = new Set();
  for (const directory of ["app", "lib"])
    for (const entry of await readdir(directory, { recursive: true, withFileTypes: true }))
      if (entry.isFile() && /\.(?:ts|tsx|mjs)$/.test(entry.name))
        for (const [, name] of (
          await readFile(path.join(entry.parentPath, entry.name), "utf8")
        ).matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g))
          read.add(name);
  assert.deepEqual(
    [...read].filter((name) => !(name in available) && !(name in exempt)).sort(),
    [],
  );
});

test("the README names every secret that a deployment requires", async () => {
  const [, loop] = workflow.match(/for name in ([^;]+); do/);
  const connection = [...workflow.matchAll(/secrets\.(DEPLOY_\w+)/g)].map(([, name]) => name);
  const [sentence] = (await readFile("README.md", "utf8")).match(
    /The GitHub `production` environment must define[^.]+\./,
  );
  assert.deepEqual(
    [...sentence.matchAll(/`([A-Z_]+)`/g)].map(([, name]) => name).sort(),
    [...connection, ...loop.match(/\w+/g)].sort(),
  );
});

test("a variable moves the release to the PostgreSQL version on another port", async (t) => {
  const address = (port) => `postgresql://app:p%40ss@127.0.0.1${port}/site?schema=public`;
  const release = async (variables) => (await containerEnvironment(t, variables)).DATABASE_URL;
  assert.equal(await release({ DATABASE_URL: address(":5432") }), address(":5432"));
  const moved = { DATABASE_PORT: "5433" };
  for (const port of [":5432", ""])
    assert.equal(await release({ ...moved, DATABASE_URL: address(port) }), address(":5433"));
  for (const wrong of [{ DATABASE_PORT: "5433/other" }, { DATABASE_URL: "unexpected" }])
    await assert.rejects(
      release({ DATABASE_URL: address(":5432"), ...moved, ...wrong }),
      /unexpected form/,
    );
});
