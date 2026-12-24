import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Every local account can read the arguments of a running process. Each shim records them before it runs the command.
const recordArguments =
  "#!/usr/bin/env bash\nset -euo pipefail\n" + 'printf "%s\\n" "$0" "$@" >>"$ARGUMENT_LOG"\n';

async function runScript(t, script, { shims, env, input = "" }) {
  const directory = await mkdtemp(path.join(tmpdir(), "festival-arguments-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  await mkdir(bin);
  for (const [name, body] of Object.entries(shims)) {
    await writeFile(path.join(bin, name), recordArguments + body);
    await chmod(path.join(bin, name), 0o755);
  }
  const argumentLog = path.join(directory, "arguments");
  const child = spawn("bash", [path.resolve(script)], {
    env: {
      ...process.env,
      ...env(directory),
      PATH: `${bin}:${process.env.PATH}`,
      ARGUMENT_LOG: argumentLog,
    },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => (output += chunk));
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  const [status] = await once(child, "close");
  return {
    directory,
    status,
    output,
    processArguments: await readFile(argumentLog, "utf8").catch(() => ""),
  };
}

async function runTimer(t, script, reply, env) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { authorization, "content-type": contentType } = request.headers;
    requests.push({ method: request.method, url: request.url, authorization, contentType, body });
    response.end(JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const curl = execFileSync("bash", ["-c", "command -v curl"], { encoding: "utf8" }).trim();
  const result = await runScript(t, script, {
    shims: { curl: `exec "${curl}" "$@"\n` },
    env: (directory) => ({
      NODE_BINARY: process.execPath,
      ...env(directory, `http://127.0.0.1:${server.address().port}`),
    }),
  });
  assert.equal(result.status, 0, result.output);
  assert.match(result.processArguments, /\/bin\/curl\n/);
  return { ...result, requests };
}

test("the notification timer authenticates without showing its secret in process arguments", async (t) => {
  const secret = "synthetic-\"internal\"-\\n-'secret'";
  const { processArguments, requests } = await runTimer(
    t,
    "scripts/notifications/dispatch-production.sh",
    { processed: 0, results: [] },
    (directory, url) => ({
      NOTIFICATION_SCHEDULER_APP_URL: url,
      INTERNAL_API_SECRET: secret,
      NOTIFICATION_SCHEDULER_STATE_FILE: path.join(directory, "state.json"),
      NOTIFICATION_SCHEDULER_LOCK_FILE: path.join(directory, "lock"),
    }),
  );
  assert.deepEqual(requests, [
    {
      method: "POST",
      url: "/api/notifications/dispatch/",
      authorization: `Bearer ${secret}`,
      contentType: "application/json",
      body: '{"limit":500}',
    },
  ]);
  assert.ok(!processArguments.includes(secret), processArguments);
});

test("the analytics timer authenticates without showing its token in process arguments", async (t) => {
  const secret = "synthetic-retention-token";
  const { processArguments, requests } = await runTimer(
    t,
    "scripts/analytics/prune-production.sh",
    { deletedAggregateRows: 0, cutoff: "2026-06-03T00:00:00.000Z", retentionDays: 90 },
    (directory, url) => ({
      ANALYTICS_RETENTION_APP_URL: url,
      ANALYTICS_RETENTION_TOKEN: secret,
      ANALYTICS_RETENTION_STATE_FILE: path.join(directory, "state.json"),
      ANALYTICS_RETENTION_LOCK_FILE: path.join(directory, "lock"),
    }),
  );
  assert.deepEqual(requests, [
    {
      method: "POST",
      url: "/api/analytics/prune/",
      authorization: `Bearer ${secret}`,
      contentType: undefined,
      body: "",
    },
  ]);
  assert.ok(!processArguments.includes(secret), processArguments);
});

const bootstrap = (t, input, env = {}) =>
  runScript(t, "scripts/deploy/bootstrap-postgres.sh", {
    // sudo -u postgres psql ...: record both commands and keep what psql reads.
    shims: { sudo: 'shift 2\nexec "$@"\n', psql: 'cat >"$SQL_LOG"\n' },
    env: (directory) => ({ SQL_LOG: path.join(directory, "sql"), ...env }),
    input,
  });

test("the database bootstrap passes the password to psql without process arguments", async (t) => {
  const password = "synthetic 'quoted' \\n password";
  // The variable of the former setup command must not bring the password back into the arguments.
  const { directory, status, output, processArguments } = await bootstrap(t, `${password}\n`, {
    FESTIVAL_DB_PASSWORD: password,
  });
  assert.equal(status, 0, output);
  assert.match(processArguments, /\/bin\/sudo\n-u\npostgres\npsql\n[^]*\/bin\/psql\n/);
  assert.ok(!processArguments.includes(password), processArguments);
  assert.ok(!output.includes(password), output);
  const sql = await readFile(path.join(directory, "sql"), "utf8");
  assert.equal(sql.split("\n")[0], "\\set role_password 'synthetic \\'quoted\\' \\\\n password'");
  assert.match(sql, /ALTER ROLE %I LOGIN PASSWORD %L', :'role_name', :'role_password'/);
});

test("the database bootstrap stops before psql when standard input has no usable password", async (t) => {
  for (const input of ["", "too-short\n"]) {
    // Whoever still sets the former variable has to learn where the password is read now.
    const { status, output, processArguments } = await bootstrap(t, input, {
      FESTIVAL_DB_PASSWORD: "synthetic-former-password",
    });
    assert.equal(status, 2, output);
    assert.match(output, /password on standard input needs at least 24 characters/);
    assert.equal(processArguments, "");
  }
});
