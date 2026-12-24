import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

/** Runs the dispatcher as its service does and returns the address that it called. */
async function calledAddress(serviceEnvironment) {
  const directory = await mkdtemp(path.join(tmpdir(), "festival-notifications-"));
  try {
    const addressFile = path.join(directory, "address");
    const stateFile = path.join(directory, "state.json");
    await writeFile(
      path.join(directory, "curl"),
      `#!/usr/bin/env bash
printf '%s' "\${@: -1}" > "$ADDRESS_FILE"
while [[ "$1" != --output ]]; do shift; done
printf '{"processed":0,"results":[]}' > "$2"
printf 200
`,
      { mode: 0o755 },
    );
    const result = spawnSync("bash", ["scripts/notifications/dispatch-production.sh"], {
      encoding: "utf8",
      env: {
        ...serviceEnvironment,
        // systemd prefers the values of the environment file, which always has the public address.
        APP_URL: "https://public.example.test",
        INTERNAL_API_SECRET: "test-only-secret",
        PATH: `${directory}:${process.env.PATH}`,
        NODE_BINARY: process.execPath,
        NOTIFICATION_SCHEDULER_STATE_FILE: stateFile,
        NOTIFICATION_SCHEDULER_LOCK_FILE: path.join(directory, "dispatch.lock"),
        ADDRESS_FILE: addressFile,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).ok, true);
    return await readFile(addressFile, "utf8");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The Environment= values that the installer writes into the notification service. */
async function installedEnvironment(port) {
  const installer = await readFile("scripts/deploy/install-release.sh", "utf8");
  const [, unit] = installer.match(/\$service-notifications\.service" (<<UNIT\n[^]*?\nUNIT\n)/);
  const rendered = spawnSync("bash", ["-c", `cat ${unit}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, port },
  });
  assert.equal(rendered.status, 0, rendered.stderr);
  const values = rendered.stdout.matchAll(/^Environment=(\w+)=(.*)$/gm);
  return Object.fromEntries([...values].map(([, name, value]) => [name, value]));
}

test("production owns notification scheduling", async () => {
  const [installer, runner, packager] = await Promise.all([
    readFile("scripts/deploy/install-release.sh", "utf8"),
    readFile("scripts/notifications/dispatch-production.sh", "utf8"),
    readFile("scripts/deploy/package-release.sh", "utf8"),
  ]);
  assert.match(installer, /OnUnitInactiveSec=10min/);
  assert.match(installer, /Persistent=true/);
  assert.match(installer, /systemctl enable --now "\$service-notifications.timer"/);
  assert.match(runner, /flock -n/);
  assert.match(runner, /authorization: Bearer \$INTERNAL_API_SECRET/);
  assert.doesNotMatch(runner, /--fail-with-body/);
  assert.match(runner, /--write-out '%\{http_code\}'/);
  assert.match(runner, /\[\[ "\$http_status" == 2\?\? \]\]/);
  assert.doesNotMatch(runner, /INTERNAL_API_SECRET.*state_file/);
  assert.match(runner, /lastDeliveryAt: hadDelivery \? finishedAt : previous\.lastDeliveryAt/);
  assert.match(
    runner,
    /lastDeliveryStatuses: hadDelivery \? statuses : previous\.lastDeliveryStatuses/,
  );
  assert.match(packager, /scripts\/notifications\/dispatch-production\.sh/);
});

test("the dispatcher calls the application on loopback, not at the public address", async () => {
  assert.equal(await calledAddress({}), "http://127.0.0.1:3100/api/notifications/dispatch/");
  assert.equal(
    await calledAddress(await installedEnvironment("4100")),
    "http://127.0.0.1:4100/api/notifications/dispatch/",
  );
});
