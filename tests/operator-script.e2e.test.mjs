// Runs the command line of the automation administrator against the real handlers, served by the test process.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { auditEntryView } from "../lib/admin.ts";
import { db } from "./support/db.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { callRoute, origin } from "./support/site-client.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const site = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const { method, url, headers } = request;
  const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
  // The script reads administrative pages too. Their content needs Next.
  const answer = url.startsWith("/admin/")
    ? new Response("page")
    : await callRoute(url, { method, headers, body });
  response.writeHead(answer.status, Object.fromEntries(answer.headers));
  response.end(Buffer.from(await answer.arrayBuffer()));
});

async function operator(args, { body = "", env } = {}) {
  const child = spawn(process.execPath, ["scripts/admin-operator.mjs", ...args], {
    env: {
      ...process.env,
      APP_URL: origin,
      PORT: String(site.address().port),
      DEPLOYED_COMMIT: "development",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(body);
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}
const read = ["GET", "/api/admin"];
const sessions = () => db.session.count({ where: { userId: OPERATOR_ID } });
const switches = (name) =>
  db.adminAuditEntry.findMany({ where: { action: `admin.operator.${name}` } });

test.before(async () => {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  await db.user.updateMany({ where: { id: OPERATOR_ID }, data: { role: "USER" } });
});
test.after(async () => {
  site.close();
  await db.$disconnect();
});

test("the operator is off until it is enabled", async () => {
  assert.equal((await operator(read)).code, 1);
});

test("enabling the operator twice is recorded once", async () => {
  const before = (await switches("enabled")).length;
  const enabled = await Promise.all([operator(["enable"]), operator(["enable"])]);
  assert.ok(enabled.every(({ code }) => code === 0));
  const added = (await switches("enabled")).slice(before);
  assert.deepEqual(
    added.map((entry) => auditEntryView(entry).detail),
    ['{"enabled":true}'],
  );
});

test("a request reads the API and the pages and leaves no session", async () => {
  const [api, page] = await Promise.all([operator(read), operator(["GET", "/admin/corrections"])]);
  assert.equal(api.code, 0, api.stderr);
  assert.ok(Array.isArray(JSON.parse(api.stdout).drafts));
  assert.deepEqual([page.code, page.stdout.trim()], [0, "page"]);
  assert.equal(await sessions(), 0);
});

test("the script refuses another release, other routes and unreadable input", async () => {
  const invalid = Buffer.from('{"resourceKind":"link","resourceKey":"\u00ff"}', "latin1");
  const answers = await Promise.all([
    operator(["enable"], { env: { NODE_ENV: "production" } }),
    operator(read, { env: { DEPLOYED_COMMIT: "0".repeat(40) } }),
    operator(["GET", "/api/admin/%2e%2e/auth/me"]),
    operator(["POST", "/api/admin"], { body: invalid }),
  ]);
  assert.deepEqual(
    answers.map(({ code }) => code),
    [1, 1, 1, 1],
  );
  assert.equal(await sessions(), 0);
});

test("a write is recorded for the operator, and a refused one ends with its own code", async () => {
  const resourceKey = `operator-${randomUUID()}`;
  const values = { officialUrl: "https://operator.example.test" };
  const draft = { resourceKind: "link", resourceKey, baseRevision: 0, values };
  const [written, refused] = await Promise.all([
    operator(["POST", "/api/admin"], { body: JSON.stringify(draft) }),
    operator(["POST", "/api/admin"], { body: JSON.stringify({ ...draft, values: [] }) }),
  ]);
  assert.equal(written.code, 0, written.stderr);
  assert.equal(refused.code, 3);
  assert.equal(JSON.parse(refused.stdout).code, "invalid_values");
  const entry = await db.adminAuditEntry.findFirstOrThrow({ where: { resourceKey } });
  assert.deepEqual([entry.actorId, entry.actorLabel], [OPERATOR_ID, OPERATOR_EMAIL]);
});

test("a recipe request may be larger than a megabyte", async () => {
  const command = JSON.stringify({ operation: "identities", artistIds: ["missing"] });
  const body = " ".repeat(1_100_000) + command;
  const answer = await operator(["POST", "/api/admin/importer-recipes"], { body });
  assert.equal(answer.code, 0, answer.stderr);
  assert.deepEqual(JSON.parse(answer.stdout), []);
});

test("a disabled operator has no access and no session", async () => {
  const before = (await switches("disabled")).length;
  assert.equal((await operator(["disable"])).code, 0);
  assert.equal((await operator(read)).code, 1);
  assert.equal(await sessions(), 0);
  assert.equal((await switches("disabled")).length, before + 1);
});
