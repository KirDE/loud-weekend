import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transform } from "esbuild";
import * as newPassword from "../lib/new-password.ts";
import * as databaseErrors from "../lib/database-errors.ts";
import { storedRows } from "./support/stored-rows.mjs";

const require = createRequire(import.meta.url);
const [limiter, loginRoute, registerRoute] = await Promise.all(
  ["lib/password-attempts.ts", "app/api/auth/login/route.ts", "app/api/auth/register/route.ts"].map(
    async (path) => {
      const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
      return (await transform(source, { loader: "ts", format: "cjs" })).code;
    },
  ),
);
const correct = "synthetic correct password";
const owner = { id: "owner", email: "owner@example.test", passwordHash: "stored" };

// Each handler gets its own module state, a recording hash function and no real account storage.
function handlers({ compare, beforeLookup = () => {} } = {}) {
  const calls = { hashes: 0, running: 0, mostRunning: 0, sessions: 0, created: 0 };
  const hashing = async (work) => {
    calls.hashes += 1;
    calls.running += 1;
    calls.mostRunning = Math.max(calls.mostRunning, calls.running);
    try {
      return await work();
    } finally {
      calls.running -= 1;
    }
  };
  const modules = {
    zod: require("zod"),
    "node:crypto": require("node:crypto"),
    "node:net": require("node:net"),
    bcryptjs: {
      compare: (password) =>
        hashing(compare ?? (() => new Promise((done) => setImmediate(done, password === correct)))),
      hash: () => hashing(async () => "new hash"),
    },
    "@/lib/database": {
      database: storedRows({
        User: {
          where: ({ email }) => ({
            first: async () => {
              beforeLookup();
              if (email.startsWith("member")) return { ...owner, id: email, email };
              return email === owner.email ? owner : null;
            },
          }),
          create: async (row) => {
            calls.created += 1;
            return { id: "created", ...row };
          },
        },
      }),
    },
    "@/lib/database-errors": databaseErrors,
    "@/lib/auth": { createSession: async () => void (calls.sessions += 1) },
    "@/lib/api": {
      error: (message, status = 400) => Response.json({ error: message }, { status }),
    },
    "@/lib/admin-operator-identity": { isOperatorEmail: () => false },
    "@/lib/bounded-json": { readSmallJson: (request) => request.json() },
    "@/lib/new-password": newPassword,
    "@/lib/request-origin": { rejectUntrustedOrigin: () => null },
  };
  const load = (code) => {
    const module = { exports: {} };
    new Function("require", "module", "exports", code)(
      (key) => {
        if (!Object.hasOwn(modules, key)) throw new Error(`Unexpected dependency: ${key}`);
        return modules[key];
      },
      module,
      module.exports,
    );
    return module.exports;
  };
  modules["@/lib/password-attempts"] = load(limiter);
  const send = (route) => (email, password, address) =>
    route.POST(
      new Request("https://synthetic.test/", {
        method: "POST",
        headers: address ? { "x-real-ip": address } : {},
        body: JSON.stringify({ email, password }),
      }),
    );
  return { login: send(load(loginRoute)), register: send(load(registerRoute)), calls };
}

const statuses = async (count, request) => {
  const seen = {};
  for (let index = 0; index < count; index += 1) {
    const { status } = await request(index);
    seen[status] = (seen[status] ?? 0) + 1;
  }
  return seen;
};

test("wrong passwords for one account stop before hashing and recover after the window", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const { login, calls } = handlers();
  const guess = () => login(owner.email, "wrong", "192.0.2.1");
  assert.deepEqual(await statuses(40, guess), { 401: 10, 429: 30 });
  assert.equal(calls.hashes, 10);

  const limited = await login(owner.email.toUpperCase(), correct, "192.0.2.1");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "900");
  assert.equal((await limited.json()).error, "Too many attempts. Please try again later.");

  // Someone else's guesses do not lock the owner out on another network.
  assert.equal((await login(owner.email, correct, "198.51.100.1")).status, 200);
  assert.equal(calls.sessions, 1);

  t.mock.timers.tick(15 * 60 * 1000);
  assert.equal((await login(owner.email, correct, "192.0.2.1")).status, 200);
});

test("parallel guesses cannot pass the limit together and hash one at a time", async () => {
  const { login, calls } = handlers();
  const checked = [];
  for (let round = 0; round < 5; round += 1) {
    const responses = await Promise.all(
      Array.from({ length: 30 }, () => login(owner.email, "wrong", "192.0.2.1")),
    );
    checked.push(responses.filter(({ status }) => status === 401).length);
  }
  assert.deepEqual(checked, [3, 3, 3, 1, 0]);
  assert.equal(calls.hashes, 10);
  assert.equal(calls.mostRunning, 1);
});

test("the limit does not reveal whether an account exists", async () => {
  const { login } = handlers();
  const guess = () => login("nobody@example.test", "wrong", "192.0.2.1");
  assert.deepEqual(await statuses(12, guess), { 401: 10, 429: 2 });
});

test("one network cannot try many accounts, including from a rotating IPv6 suffix", async () => {
  for (const address of [
    () => "192.0.2.1",
    () => "::ffff:192.0.2.1",
    (index) => `2001:db8:0:7:${index.toString(16)}::1`,
    (index) => (index % 2 ? "2001:db8::1" : "2001:0DB8:0:0:9::1"),
  ]) {
    const { login } = handlers();
    const spray = (index) => login(`user${index}@example.test`, "wrong", address(index));
    assert.deepEqual(await statuses(60, spray), { 401: 50, 429: 10 });
    assert.equal((await login(owner.email, correct, "::ffff:198.51.100.1")).status, 200);
    assert.equal((await login(owner.email, correct, "2001:db8:0:8::1")).status, 200);
  }
});

test("guesses spread over many networks or without a client address stay bounded", async () => {
  for (const address of [(index) => `192.0.2.${index}`, () => undefined, () => "forged"]) {
    const { login } = handlers();
    const guess = (index) => login(owner.email, "wrong", address(index));
    assert.deepEqual(await statuses(110, guess), { 401: 100, 429: 10 });
    assert.equal((await login("nobody@example.test", "wrong", address(200))).status, 401);
  }
});

test("successful sign-ins do not use up attempts", async () => {
  const { login, calls } = handlers();
  const signIn = () => login(owner.email, correct, "192.0.2.1");
  assert.deepEqual(await statuses(30, signIn), { 200: 30 });
  assert.equal(calls.sessions, 30);
});

test("correct sign-ins to several accounts are still bounded for one network", async () => {
  const { login, calls } = handlers();
  const signIn = (index) => login(`member${index % 5}@example.test`, correct, "192.0.2.1");
  assert.deepEqual(await statuses(210, signIn), { 200: 200, 429: 10 });
  assert.equal(calls.hashes, 200);
  assert.equal((await login(owner.email, correct, "198.51.100.1")).status, 200);
});

test(
  "parallel correct sign-ins from one network leave room in the hashing queue",
  { timeout: 20_000 },
  async () => {
    let finish;
    const blocked = new Promise((done) => (finish = done));
    const { login, register, calls } = handlers({ compare: () => blocked });
    const crowd = Array.from({ length: 50 }, (_, index) =>
      login(`member${index % 5}@example.test`, correct, "192.0.2.1"),
    );
    await new Promise(setImmediate);
    const others = [
      login(owner.email, correct, "198.51.100.1"),
      register("new@example.test", correct, "198.51.100.2"),
    ];
    await new Promise(setImmediate);
    finish(true);
    assert.deepEqual(
      (await Promise.all(others)).map(({ status }) => status),
      [200, 201],
    );
    const accepted = (await Promise.all(crowd)).filter(({ status }) => status === 200);
    assert.equal(accepted.length, 3);
    assert.equal(calls.mostRunning, 1);
  },
);

test("an outage before the password check does not use up attempts", async () => {
  let down = true;
  const beforeLookup = () => {
    if (down) throw new Error("Synthetic outage");
  };
  const { login } = handlers({ beforeLookup });
  const signIn = () => login(owner.email, correct, "192.0.2.1");
  for (let index = 0; index < 15; index += 1) await assert.rejects(signIn, /Synthetic outage/);
  down = false;
  assert.equal((await signIn()).status, 200);
});

test("registration from one network is limited before it hashes or creates an account", async () => {
  const { register, calls } = handlers();
  const create = (index) => register(`new${index}@example.test`, correct, "192.0.2.1");
  assert.deepEqual(await statuses(25, create), { 201: 20, 429: 5 });
  assert.deepEqual([calls.hashes, calls.created], [20, 20]);
  assert.equal((await register("other@example.test", correct, "198.51.100.1")).status, 201);
});

test(
  "a full hashing queue turns requests away without spending attempts",
  { timeout: 20_000 },
  async () => {
    let finish;
    const blocked = new Promise((done) => (finish = done));
    const { login, register, calls } = handlers({ compare: () => blocked });
    const queued = Array.from({ length: 20 }, (_, index) =>
      login(owner.email, correct, `192.0.2.${index}`),
    );
    await new Promise(setImmediate);
    const spare = "198.51.100.1";
    assert.deepEqual(await statuses(15, () => login(owner.email, correct, spare)), { 429: 15 });
    assert.equal((await register("new@example.test", correct, spare)).status, 429);
    assert.equal(calls.created, 0);

    finish(true);
    assert.ok((await Promise.all(queued)).every(({ status }) => status === 200));
    assert.equal(calls.mostRunning, 1);
    assert.equal((await login(owner.email, correct, spare)).status, 200);
  },
);
