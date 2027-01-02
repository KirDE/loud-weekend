import { shellLogicalLines } from "./support/source-contracts.mjs";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const script = path.resolve("scripts/deploy/reconfigure-webserver.sh");

test("release packaging includes the helper required by the installer", async () => {
  const packager = await readFile("scripts/deploy/package-release.sh", "utf8");
  const installer = await readFile("scripts/deploy/install-release.sh", "utf8");

  assert.match(packager, /cp scripts\/deploy\/reconfigure-webserver\.sh/);
  assert.match(packager, /app\/scripts\/deploy\/reconfigure-webserver\.sh/);
  assert.match(installer, /scripts\/deploy\/reconfigure-webserver\.sh/);
  assert.match(
    shellLogicalLines(packager),
    /cp scripts\/deploy\/db-due-scheduler-assets\.sh[^\n]*scripts\/deploy\/check-db-due-tick-ready/,
  );
  assert.match(packager, /app\/scripts\/deploy\/check-db-due-tick-ready/);
  assert.match(
    installer,
    /install -o root -g root -m 0755 "\$release\/scripts\/deploy\/check-db-due-tick-ready"/,
  );
});

test("production packages database-owned catalogue only", async () => {
  const workflow = await readFile(".github/workflows/deploy.yml", "utf8");
  const installer = await readFile("scripts/deploy/install-release.sh", "utf8");
  const packager = await readFile("scripts/deploy/package-release.sh", "utf8");

  assert.doesNotMatch(workflow, /CATALOG_READ_MODE/);
  assert.doesNotMatch(workflow, /CATALOG_DATABASE_FALLBACK_ENABLED/);
  assert.doesNotMatch(installer, /backfill-catalog/);
  assert.doesNotMatch(packager, /backfill-catalog/);
});

test("the generated Apache vhost bypasses ModSecurity only for logout", async () => {
  const installer = await readFile("scripts/deploy/install-release.sh", "utf8");

  assert.match(installer, /<IfModule mod_security2\.c>/);
  assert.match(installer, /<LocationMatch "\^\/api\/auth\/logout\/\?\$">/);
  assert.match(installer, /SecRuleEngine Off/);
  assert.deepEqual(
    [...installer.matchAll(/<LocationMatch "([^"]+)">/g)].map((match) => match[1]),
    ["^/api/auth/logout/?$"],
  );
});

test("release activation explicitly restarts an already-running service", async () => {
  const installer = await readFile("scripts/deploy/install-release.sh", "utf8");

  assert.match(installer, /systemctl enable "\$service"/);
  assert.match(installer, /systemctl restart "\$service"/);
  assert.doesNotMatch(installer, /systemctl enable --now "\$service"/);
});

test("release activation configures both Plesk HTTP and HTTPS virtual hosts", async () => {
  const installer = await readFile("scripts/deploy/install-release.sh", "utf8");

  assert.match(
    installer,
    /for vhost in "\$vhost_directory\/vhost\.conf" "\$vhost_directory\/vhost_ssl\.conf"/,
  );
  assert.match(installer, /ProxyPass \/ http:\/\/127\.0\.0\.1:\$port\//);
  assert.match(installer, /ProxyPassReverse \/ http:\/\/127\.0\.0\.1:\$port\//);
  assert.match(installer, /RequestHeader set X-Forwarded-Proto "https" env=HTTPS/);
  const vhostTemplate = installer.indexOf('cat > "$vhost"');
  const loopEnd = installer.indexOf("\ndone\n", vhostTemplate);
  const nginxVhost = installer.indexOf('nginx_vhost="', loopEnd);
  assert.ok(vhostTemplate >= 0 && loopEnd > vhostTemplate && nginxVhost > loopEnd);
});

test("release activation stages the new environment and rollback restores the previous one", async () => {
  const installer = await readFile("scripts/deploy/install-release.sh", "utf8");

  const stage = installer.indexOf('install -o root -g root -m 0600 "$env_source" "$staged_env"');
  const migration = installer.indexOf("scripts/migrate-database.ts");
  const backup = installer.indexOf('cp -p "$env_file" "$previous_env"');
  const activateEnv = installer.indexOf('install -m 0600 "$staged_env" "$env_file"');
  const activateRelease = installer.indexOf('ln -sfn "$release" "$app_root/current"');
  const rollbackRelease = installer.indexOf('ln -sfn "$previous" "$app_root/current"');
  const rollbackCheck = installer.indexOf("if prior_release_is_active; then");
  const rollbackEnv = installer.indexOf('put_back "production.env" restore_environment');
  const rollbackRestart = installer.indexOf(
    'put_back "web service (health not checked)" systemctl restart "$service"',
  );

  assert.ok(stage >= 0, "new environment is staged with protected permissions");
  assert.ok(stage < migration, "staged environment is available to migrations");
  assert.ok(migration < backup, "shared environment remains unchanged until activation");
  assert.ok(
    backup < activateEnv && activateEnv < activateRelease,
    "environment and release activate in order",
  );
  assert.ok(activateRelease < rollbackRelease, "rollback follows activation health failure");
  assert.ok(
    rollbackCheck >= 0 && rollbackCheck < rollbackEnv,
    "previous release is restored before its environment",
  );
  assert.ok(
    rollbackEnv < rollbackRestart,
    "previous environment is restored before service restart",
  );
  assert.match(
    installer,
    /mv -f "\$previous_env" "\$env_file"\n\s+else\n\s+rm -f "\$env_file"\n\s+fi/,
  );
});

async function executable(file, contents) {
  await writeFile(file, `#!/usr/bin/env bash\nset -euo pipefail\n${contents}\n`);
  await chmod(file, 0o755);
}

test("uses the supported Plesk httpdmng executable", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "festival-plesk-"));
  const log = path.join(directory, "calls.log");
  const httpdmng = path.join(directory, "httpdmng");
  await executable(httpdmng, `printf 'httpdmng:%s\\n' "$*" >> "${log}"`);

  const result = spawnSync("bash", [script, "loudweekend.eu"], {
    encoding: "utf8",
    env: { ...process.env, PLESK_HTTPDMNG: httpdmng },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(log, "utf8"), "httpdmng:--reconfigure-domain loudweekend.eu\n");
});

test("validates Apache before reloading when Plesk is unavailable", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "festival-apache-"));
  const log = path.join(directory, "calls.log");
  await executable(
    path.join(directory, "apache2ctl"),
    `printf 'apache2ctl:%s\\n' "$*" >> "${log}"`,
  );
  await executable(path.join(directory, "systemctl"), `printf 'systemctl:%s\\n' "$*" >> "${log}"`);

  const result = spawnSync("bash", [script, "loudweekend.eu"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      PLESK_HTTPDMNG: path.join(directory, "missing"),
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(log, "utf8"), "apache2ctl:configtest\nsystemctl:reload apache2\n");
});
