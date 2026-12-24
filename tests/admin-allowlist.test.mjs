import assert from "node:assert/strict";
import { glob } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import {
  OPERATOR_COOKIE,
  OPERATOR_EMAIL,
  OPERATOR_ID,
  operatorTokenHash,
} from "../lib/admin-operator-identity.ts";
import { SESSION_COOKIE, sessionTokenHash } from "../lib/session-token.ts";

// The real handlers, guards and session readers run. Only the request cookies and the database are replaced.
const origin = "https://radar.example";
const token = "t".repeat(43);
const cookies = new Map();
const audit = [];
let session = null;
globalThis.testCookies = { get: (name) => cookies.get(name) };
globalThis.prisma = {
  session: {
    findUnique: async ({ where }) => (session?.tokenHash === where.tokenHash ? session : null),
  },
  adminAuditEntry: {
    create: async ({ data }) => {
      audit.push(data);
      return { id: "audit" };
    },
  },
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "next/headers") return nextResolve(specifier, context);
    const source = "export const cookies = async () => globalThis.testCookies";
    return { url: `data:text/javascript,${source}`, shortCircuit: true };
  },
});

function signIn(user) {
  cookies.clear();
  audit.length = 0;
  session = null;
  if (!user) return;
  const operator = user.id === OPERATOR_ID;
  const createdAt = new Date();
  cookies.set(operator ? OPERATOR_COOKIE : SESSION_COOKIE, { value: token });
  session = {
    tokenHash: operator ? operatorTokenHash(token) : sessionTokenHash(token),
    userId: user.id,
    user: { passwordHash: null, emailVerifiedAt: null, ...user },
    createdAt,
    expiresAt: new Date(+createdAt + 30_000),
  };
}

const person = (role, email = "listed@example.test") => ({ id: "person", role, email });
const removed = "removed@example.test";
const refresh = { action: "festival.refresh", target: "fixture-festival" };
const draft = { action: "festival.save-draft", target: "fixture-festival" };

function call(handler, method = "POST", body = draft) {
  const request = new Request(`${origin}/api/admin/`, {
    method,
    headers: { origin, "content-type": "application/json" },
    ...(method !== "GET" && { body: JSON.stringify(body) }),
  });
  return handler(request, {
    params: Promise.resolve({ id: "fixture", reference: "fixture", slug: "fixture-festival" }),
  });
}

test.before(() => {
  process.env.ADMIN_EMAILS = "listed@example.test";
  process.env.APP_URL = origin;
});

test("every admin API handler denies an administrator who is not in ADMIN_EMAILS", async () => {
  signIn(person("ADMIN", removed));
  const answers = {};
  for await (const file of glob("app/api/admin/**/route.ts")) {
    const route = await import(`../${file}`);
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      if (route[method]) answers[`${method} ${file}`] = (await call(route[method], method)).status;
    }
  }
  assert.ok(Object.keys(answers).length > 0);
  assert.deepEqual(
    Object.entries(answers).filter(([, status]) => status !== 403),
    [],
  );
  assert.deepEqual(audit, []);
});

test("admin actions need a session, an allowlisted email and a sufficient role", async () => {
  const { POST } = await import("../app/api/admin/actions/route.ts");
  for (const [user, body, status] of [
    [null, draft, 401],
    [person("USER"), draft, 403],
    [person("EDITOR", removed), draft, 403],
    [person("EDITOR"), refresh, 403],
    [person("EDITOR"), draft, 202],
    [person("ADMIN"), refresh, 202],
    [{ id: OPERATOR_ID, role: "ADMIN", email: OPERATOR_EMAIL }, refresh, 202],
  ]) {
    signIn(user);
    assert.equal((await call(POST, "POST", body)).status, status, JSON.stringify([user, body]));
    assert.deepEqual(
      audit.map(({ actorId }) => actorId),
      status === 202 ? [user.id] : [],
    );
  }
});

test("importer recipes stay open to listed administrators and the operator", async () => {
  const { POST } = await import("../app/api/admin/importer-recipes/route.ts");
  for (const [user, status] of [
    [null, 401],
    [person("EDITOR"), 403],
    // Authorized requests reach body validation, which rejects this fixture.
    [person("ADMIN"), 400],
    [{ id: OPERATOR_ID, role: "ADMIN", email: OPERATOR_EMAIL }, 400],
  ]) {
    signIn(user);
    assert.equal((await call(POST)).status, status, JSON.stringify(user));
  }
});
