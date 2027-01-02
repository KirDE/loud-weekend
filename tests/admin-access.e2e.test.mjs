import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  OPERATOR_COOKIE,
  OPERATOR_EMAIL,
  OPERATOR_ID,
  operatorTokenHash,
} from "../lib/admin-operator-identity.ts";
import { db } from "./support/db.ts";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../lib/session-token.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { adminClient, callRoute, operatorClient, SiteClient } from "./support/site-client.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

// Loads the larger handlers, so that this time does not count for the first test.
await callRoute("/api/admin/changes/missing");
await callRoute("/api/admin/refresh/missing");

const foreign = { origin: "https://foreign.example" };
const draft = () => ({
  resourceKind: "link",
  resourceKey: randomUUID(),
  baseRevision: 0,
  values: { officialUrl: "https://editor.example.test" },
});
const refresh = ["/api/admin/refresh/wacken-open-air", "POST"];

test("visitors and accounts without a role cannot read or change anything", async () => {
  for (const client of [new SiteClient(), (await adminClient("USER")).client])
    for (const [path, method, body] of [
      ["/api/admin", "GET"],
      ["/api/admin", "POST", draft()],
      ["/api/admin/changes/missing", "POST", { decision: "approve" }],
      ["/api/admin/drafts/missing", "PATCH", { values: { city: "x" } }],
      ["/api/admin/drafts/missing", "DELETE"],
      ["/api/admin/parser-runs/missing/log", "GET"],
      refresh,
    ])
      assert.equal((await client.json(path, method, body)).status, 403, `${method} ${path}`);
});

test("an editor prepares drafts, but does not start a refresh", async () => {
  const { client } = await adminClient("EDITOR");
  assert.equal((await client.json("/api/admin")).status, 200);
  assert.equal((await client.json("/api/admin", "POST", draft())).status, 201);
  assert.equal((await client.json(...refresh)).status, 403);
});

test("nobody registers with the address of the automation administrator", async () => {
  const client = new SiteClient();
  const password = "Unused long test password";
  const register = { email: OPERATOR_EMAIL.toUpperCase(), password };
  assert.equal((await client.json("/api/auth/register", "POST", register)).status, 409);
  const passkey = { email: OPERATOR_EMAIL };
  const options = await client.json("/api/auth/passkey/register/options", "POST", passkey);
  assert.equal(options.status, 409);
});

test("the session of the operator and the session of a browser do not replace each other", async () => {
  const operator = await operatorClient();
  const status = async (path) => (await operator.json(path)).status;
  assert.deepEqual([await status("/api/admin"), await status("/api/auth/me")], [200, 401]);
  const token = operator.cookies.get(OPERATOR_COOKIE);
  operator.cookies = new Map([[SESSION_COOKIE, token]]);
  assert.equal(await status("/api/admin"), 403);
  const browserToken = newSessionToken();
  const expiresAt = new Date(Date.now() + 30_000);
  await db.session.create({
    data: { userId: OPERATOR_ID, tokenHash: sessionTokenHash(browserToken), expiresAt },
  });
  operator.cookies = new Map([[SESSION_COOKIE, browserToken]]);
  assert.equal(await status("/api/auth/me"), 401);
  assert.equal(await status("/api/admin"), 403);
});

test("the operator loses access with its session, its role or a foreign origin", async () => {
  const operator = await operatorClient();
  const status = async () => (await operator.json("/api/admin")).status;
  assert.equal((await operator.json("/api/admin", "POST", draft(), foreign)).status, 403);
  const session = { tokenHash: operatorTokenHash(operator.cookies.get(OPERATOR_COOKIE)) };
  const expire = (expiresAt) => db.session.update({ where: session, data: { expiresAt } });
  await expire(new Date(Date.now() - 1000));
  assert.equal(await status(), 403);
  await expire(new Date(Date.now() + 30_000));
  assert.equal(await status(), 200);
  await db.user.update({ where: { id: OPERATOR_ID }, data: { role: "USER" } });
  assert.equal(await status(), 403);
});
