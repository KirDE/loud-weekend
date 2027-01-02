import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "./support/db.ts";
import { LANGUAGE_KEY } from "../lib/language-preference.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import "./support/mock-google-oidc.mjs";
import { origin, signedInClient, SiteClient } from "./support/site-client.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const password = "correct horse battery staple";
const foreign = { origin: "https://foreign.example" };
const address = (name) => `${name}-${randomUUID()}@example.test`;
const register = (client, email) => client.json("/api/auth/register", "POST", { email, password });
const signIn = (client, email, secret = password) =>
  client.json("/api/auth/login", "POST", { email, password: secret });
const signedIn = async (client) => (await client.json("/api/auth/me")).status === 200;
const currentUser = async (client) => (await (await client.json("/api/auth/me")).json()).user;
const setCookie = (response, start) =>
  response.headers.getSetCookie().find((value) => value.startsWith(start));

test.after(() => db.$disconnect());

test("nobody reads account data without a session", async () => {
  const anonymous = new SiteClient();
  assert.equal(await signedIn(anonymous), false);
  for (const [path, method, body] of [
    ["/api/sync/favorites", "GET"],
    ["/api/sync/budgets", "GET"],
    ["/api/share", "POST", { documentId: "x" }],
    ["/api/spotify/sync", "POST"],
  ])
    assert.equal((await anonymous.json(path, method, body)).status, 401, path);
});

test("a passkey sign-in is bound to this site and to one ceremony", async () => {
  const client = new SiteClient();
  const options = (headers) => client.json("/api/auth/passkey/login/options", "POST", {}, headers);
  assert.equal((await options(foreign)).status, 403);
  const started = await options();
  assert.equal(started.status, 200);
  const ceremony = setCookie(started, "festival_radar_passkey_ceremony=");
  for (const part of [/HttpOnly/i, /SameSite=Strict/i, /Path=\/api\/auth\/passkey/i])
    assert.match(ceremony, part);
  assert.ok((await started.json()).options.challenge);
  const answer = await client.json("/api/auth/passkey/login/verify", "POST", { id: "unknown" });
  assert.equal(answer.status, 401);
  const removed = setCookie(answer, "festival_radar_passkey_ceremony=;");
  assert.match(removed, /Path=\/api\/auth\/passkey/i);
});

test("an address registers once, also in parallel and in another spelling", async () => {
  const email = address("register");
  const invalid = { email: "bad", password: "short" };
  const refused = await new SiteClient().json("/api/auth/register", "POST", invalid);
  assert.equal(refused.status, 400);
  const answers = await Promise.all([1, 2].map(() => register(new SiteClient(), email)));
  assert.deepEqual(answers.map(({ status }) => status).sort(), [201, 409]);
  assert.equal((await register(new SiteClient(), email.toUpperCase())).status, 409);
  const passkey = await new SiteClient().json("/api/auth/passkey/register/options", "POST", {
    email,
  });
  assert.equal(passkey.status, 409);
});

test("a registration signs in with a protected cookie, and its address is not confirmed", async () => {
  const client = new SiteClient();
  const registration = await register(client, address("cookie"));
  const session = setCookie(registration, "festival_radar_session=");
  for (const part of [/HttpOnly/i, /SameSite=Lax/i, /Path=\//i, /Expires=/i])
    assert.match(session, part);
  assert.equal((await registration.json()).user.emailVerified, false);
  assert.equal((await currentUser(client)).emailVerified, false);
});

test("a session ends with the sign-out of this site or after its time", async () => {
  const { client, user } = await signedInClient({ email: address("sign-out") });
  const signOut = (headers) => client.json("/api/auth/logout", "POST", undefined, headers);
  assert.equal((await signOut(foreign)).status, 403);
  assert.equal(await signedIn(client), true);
  const cookies = new Map(client.cookies);
  assert.equal((await signOut()).status, 204);
  assert.equal(await signedIn(client), false);
  client.cookies = cookies;
  assert.equal(await signedIn(client), false, "a copy of the cookie is of no use");

  const expired = await signedInClient({ email: address("expired") });
  const where = { userId: expired.user.id };
  await db.session.updateMany({ where, data: { expiresAt: new Date(0) } });
  assert.equal(await signedIn(expired.client), false);
  assert.equal(await db.session.count({ where: { userId: user.id } }), 0);
});

test("only the right password signs in", async () => {
  const email = address("password");
  await register(new SiteClient(), email);
  const client = new SiteClient();
  assert.equal((await signIn(client, email, "wrong")).status, 401);
  assert.equal(await signedIn(client), false);
  assert.equal((await signIn(client, email)).status, 200);
  assert.equal(await signedIn(client), true);
});

test("each sign-in deletes a bounded batch of expired sessions and keeps valid ones", async () => {
  const email = address("expired-batch");
  const operator = { id: OPERATOR_ID, email: OPERATOR_EMAIL };
  await db.user.upsert({ where: { id: OPERATOR_ID }, create: operator, update: {} });
  const expiresAt = new Date(Date.now() - 60_000);
  const addExpired = (name, owners) =>
    db.session.createMany({
      data: owners.map((userId, index) => ({ userId, tokenHash: `${name}-${index}`, expiresAt })),
    });
  // Deleted rows in front of the only session let PostgreSQL plan for a single row. The limit must hold there too.
  await db.session.deleteMany();
  await db.$executeRaw`VACUUM "Session"`;
  await addExpired("deleted", Array(101).fill(OPERATOR_ID));
  const valid = new SiteClient();
  const userId = (await (await register(valid, email)).json()).user.id;
  await db.session.deleteMany({ where: { userId: OPERATOR_ID } });
  await db.$executeRaw`VACUUM ANALYZE "Session"`;
  await addExpired("expired", [...Array(101).fill(userId), OPERATOR_ID]);
  // The last sign-in finds nothing to delete.
  for (const remaining of [1, 0, 0]) {
    assert.equal((await signIn(new SiteClient(), email)).status, 200);
    assert.equal(await db.session.count({ where: { userId, expiresAt } }), remaining);
  }
  assert.equal(await db.session.count({ where: { userId } }), 4);
  assert.equal(await signedIn(valid), true);
  assert.equal(await db.session.count({ where: { userId: OPERATOR_ID, expiresAt } }), 1);
});

const choosing = (language) => {
  const client = new SiteClient();
  client.cookies.set(LANGUAGE_KEY, language);
  return client;
};
const storedLanguage = async (id) => (await db.user.findUniqueOrThrow({ where: { id } })).language;

test("the first choice of a language belongs to the account and reaches every device", async () => {
  const email = address("language");
  const first = new SiteClient();
  const { id } = (await (await register(first, email)).json()).user;
  assert.equal(await storedLanguage(id), null, "a language that nobody chose is not saved");
  assert.equal(await first.language(), "en");

  const second = choosing("de");
  await signIn(second, email);
  assert.equal(await storedLanguage(id), "de", "the first sign-in with a choice saves it");
  assert.equal(await first.language(), "de");

  const third = choosing("ru");
  assert.equal(await third.language(), "ru");
  await signIn(third, email);
  assert.equal(await storedLanguage(id), "de", "a sign-in never replaces the setting");
  assert.equal(await third.language(), "de");
  await third.json("/api/auth/logout", "POST");
  assert.equal(await third.language(), "ru", "signing out keeps the choice of the browser");
});

test("a new language setting never overwrites a change from elsewhere", async () => {
  const { client, user } = await signedInClient({ email: address("setting"), language: "de" });
  const save = (body, by = client, headers) =>
    by.json(
      "/api/auth/language/",
      "PUT",
      { language: "ru", previous: "de", accountId: user.id, ...body },
      headers,
    );
  assert.equal((await save({}, choosing("ru"))).status, 401);
  assert.equal((await save({ language: "fr" })).status, 400);
  assert.equal((await save({ previous: undefined })).status, 400);
  assert.equal((await save({ accountId: "another-account" })).status, 409);
  assert.equal((await save({}, client, foreign)).status, 403);
  assert.equal(await storedLanguage(user.id), "de");

  const saved = await save({});
  assert.equal(saved.status, 204);
  assert.match(saved.headers.get("cache-control"), /private.*no-store/);
  assert.equal(await client.language(), "ru");
  assert.equal((await save({ language: "en" })).status, 409, "de is out of date");
  assert.equal(await storedLanguage(user.id), "ru");
});

const googleVariables = {
  AUTH_SECRET: "synthetic-auth-secret-with-at-least-32-characters",
  GOOGLE_OIDC_ENABLED: "true",
  GOOGLE_OIDC_CLIENT_ID: "integration-google-client",
  GOOGLE_OIDC_CLIENT_SECRET: "integration-google-secret",
};
function enableGoogle(t) {
  const before = { ...process.env };
  Object.assign(process.env, googleVariables);
  t.after(() => {
    for (const name of Object.keys(googleVariables))
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
  });
}
const start = (client, mode, headers) =>
  client.json(`/api/auth/google/start/?mode=${mode}`, "POST", undefined, headers);

/** The address to which Google sends the browser back after the visitor agreed there. */
async function agreed(client, mode, identity) {
  const response = await start(client, mode);
  assert.equal(response.status, 303);
  const url = new URL(response.headers.get("location"));
  const code = JSON.stringify({
    ...identity,
    nonce: url.searchParams.get("nonce"),
    challenge: url.searchParams.get("code_challenge"),
  });
  const state = url.searchParams.get("state");
  return `/api/auth/google/callback/?${new URLSearchParams({ state, code })}`;
}
async function finish(client, path, status) {
  const response = await client.json(path);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), `${origin}/planner/?google=${status}`);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
}

test("the Google sign-in does not exist until it is configured", async (t) => {
  const client = new SiteClient();
  const status = async () => (await client.json("/api/auth/google/status/")).json();
  assert.deepEqual(await status(), { available: false });
  assert.equal((await start(client, "login")).status, 404);
  assert.equal((await client.json("/api/auth/google/callback/")).status, 404);
  enableGoogle(t);
  assert.deepEqual(await status(), { available: true });
  const { headers } = await client.json("/api/auth/google/status/");
  assert.equal(headers.get("cache-control"), "private, no-store");
});

test("the Google sign-in starts from this site only, and a link needs a recent session", async (t) => {
  enableGoogle(t);
  const guest = new SiteClient();
  assert.equal((await start(guest, "login", foreign)).status, 403);
  assert.equal((await start(guest, "link")).status, 403);
  const started = await start(guest, "login");
  assert.equal(started.headers.get("cache-control"), "private, no-store");
  const [attempt] = started.headers.getSetCookie();
  assert.match(attempt, /Path=\/api\/auth\/google\/callback\/.*HttpOnly.*SameSite=Lax/i);
  const url = new URL(started.headers.get("location"));
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.searchParams.get("scope"), "openid email");

  const { client, user } = await signedInClient({ email: address("old-session") });
  const createdAt = new Date(Date.now() - 11 * 60_000);
  await db.session.updateMany({ where: { userId: user.id }, data: { createdAt } });
  const refused = await start(client, "link");
  assert.equal(refused.headers.get("location"), `${origin}/planner/?google=recent`);
});

test("Google opens an existing account only after its owner linked it", async (t) => {
  enableGoogle(t);
  const email = address("google-existing");
  const { client: owner, user } = await signedInClient({ email });
  const identity = { email, subject: email };
  const guest = new SiteClient();
  const collision = await agreed(guest, "login", identity);
  await finish(new SiteClient(), collision, "failed");
  await finish(guest, collision, "conflict");
  assert.equal(await signedIn(guest), false);

  await finish(owner, await agreed(owner, "link", identity), "connected");
  assert.equal((await currentUser(owner)).id, user.id);
  const callback = await agreed(guest, "login", identity);
  const attempt = guest.cookies.get("festival_radar_google_attempt");
  await finish(guest, callback, "connected");
  assert.equal((await currentUser(guest)).id, user.id);
  const replay = new SiteClient();
  replay.cookies.set("festival_radar_google_attempt", attempt);
  await finish(replay, callback, "failed");
  assert.equal(await signedIn(replay), false);
});

test("a new Google account keeps its only sign-in, one with a password can drop it", async (t) => {
  enableGoogle(t);
  const newcomer = new SiteClient();
  const email = address("google-new");
  await finish(newcomer, await agreed(newcomer, "login", { email, subject: email }), "connected");
  const user = await currentUser(newcomer);
  assert.deepEqual([user.email, user.emailVerified], [email, false]);
  const unlink = (client) => client.json("/api/auth/google/", "DELETE");
  assert.equal((await unlink(newcomer)).status, 409);

  const owner = await signedInClient({
    email: address("google-password"),
    passwordHash: "synthetic-hash",
    googleIdentity: { create: { subject: randomUUID() } },
  });
  assert.equal((await unlink(owner.client)).status, 204);
  const identities = { where: { userId: { in: [user.id, owner.user.id] } } };
  const linked = await db.googleIdentity.findMany(identities);
  assert.deepEqual(
    linked.map(({ userId }) => userId),
    [user.id],
  );
});
