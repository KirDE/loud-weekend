import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { transform } from "esbuild";
import * as boundedJson from "../lib/bounded-json.ts";
import * as newPassword from "../lib/new-password.ts";
import * as passwordAttempts from "../lib/password-attempts.ts";
import * as databaseErrors from "../lib/database-errors.ts";
import { rejectUntrustedOrigin } from "../lib/request-origin.ts";
import { storedRows } from "./support/stored-rows.mjs";

const require = createRequire(import.meta.url);
const appOrigin = "https://festival.example.test";
const body = { email: "visitor@example.test", password: "synthetic account password" };

process.env.APP_URL = appOrigin;

// Run the real handler; only session, database and mail boundaries are replaced.
async function account(path, createUser = async (row) => ({ id: "synthetic", ...row })) {
  const calls = [];
  const record = (name, result) => {
    return async (...args) => {
      calls.push(name);
      return result?.(...args);
    };
  };
  const dependencies = {
    "@/lib/admin-operator-identity": { isOperatorEmail: () => false },
    "@/lib/api": {
      error: (message, status = 400) => Response.json({ error: message }, { status }),
      requireUser: record("requireUser", () => ({ id: "synthetic", emailVerified: true })),
    },
    "@/lib/auth": { createSession: record("createSession") },
    "@/lib/bounded-json": boundedJson,
    "@/lib/database": {
      database: storedRows({
        User: {
          rows: record("findUser"),
          create: record("createUser", createUser),
        },
      }),
    },
    "@/lib/database-errors": databaseErrors,
    "@/lib/email-verification": {},
    "@/lib/new-password": newPassword,
    "@/lib/notification-providers": {},
    "@/lib/password-attempts": passwordAttempts,
    "@/lib/request-language": {},
    "@/lib/request-origin": { rejectUntrustedOrigin },
    bcryptjs: { hash: async () => "synthetic hash", compare: async () => false },
    zod: require("zod"),
  };
  const source = await readFile(`app/api/auth/${path}/route.ts`, "utf8");
  const { code } = await transform(source, { loader: "ts", format: "cjs", target: "es2022" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => {
      if (!Object.hasOwn(dependencies, id)) throw new Error(`Unexpected dependency: ${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
  );
  const send = (origin = appOrigin) =>
    module.exports.POST(
      new Request(`${appOrigin}/api/auth/${path}/`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(origin && { origin }) },
        body: JSON.stringify(body),
      }),
    );
  return { calls, send };
}

for (const [path, ownStatus] of [
  ["login", 401],
  ["register", 201],
  ["email-verification/request", 200],
])
  test(`${path} answers only requests from its own origin`, async () => {
    const { calls, send } = await account(path);
    for (const origin of ["https://foreign.example", "null", `${appOrigin}/path`, ""]) {
      assert.equal((await send(origin)).status, 403, origin || "missing origin");
      assert.deepEqual(calls, []);
    }
    assert.equal((await send()).status, ownStatus);
    assert.notDeepEqual(calls, []);
  });

test("register reports an address that a parallel request has just taken", async () => {
  const { calls, send } = await account("register", async () => {
    throw Object.assign(new Error("duplicate key value"), { sqlState: "23505" });
  });
  const response = await send();
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "This email is already registered." });
  assert.equal(calls.includes("createSession"), false);
});

test("register does not present another database failure as a taken address", async () => {
  const failure = new Error("connection lost");
  const { send } = await account("register", async () => {
    throw failure;
  });
  await assert.rejects(send(), failure);
});
