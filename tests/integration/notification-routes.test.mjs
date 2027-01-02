// test-suite: integration
import { databaseOf } from "../../lib/database.ts";
import { recordChange } from "../../lib/notifications.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createECDH } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const databaseName = new URL(databaseUrl).pathname.slice(1);
if (!/(?:test|integration)/i.test(databaseName))
  throw new Error(`Refusing non-test database: ${databaseName}`);

const appPort = 3231;
const providerPort = 3232;
const appUrl = `http://127.0.0.1:${appPort}`;
const providerUrl = `http://127.0.0.1:${providerPort}`;
const internalSecret = "notification-integration-secret";
const db = createPrismaClient();
let app;
let provider;
let providerStatus = 200;
let providerDelay = 0;
let providerCalls = [];

class Client {
  cookies = new Map();
  async request(path, options = {}) {
    const headers = new Headers(options.headers);
    const method = options.method ?? "GET";
    if (method !== "GET" && method !== "HEAD" && !headers.has("origin"))
      headers.set("origin", appUrl);
    if (this.cookies.size)
      headers.set("cookie", [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "));
    if (options.body && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    const response = await fetch(`${appUrl}${path}`, { ...options, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const separator = pair.indexOf("=");
      const key = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (value) this.cookies.set(key, value);
      else this.cookies.delete(key);
    }
    if (response.status === 308) {
      const location = new URL(response.headers.get("location"), appUrl);
      return this.request(`${location.pathname}${location.search}`, options);
    }
    return response;
  }
  json(path, method = "GET", body, headers) {
    return this.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}

const confirmPath = "/api/auth/email-verification/confirm/";
const mailedLink = () => new URL(providerCalls.at(-1).body.text.match(/https?:\/\/\S+/)[0]);
const internal = (path, body) =>
  new Client().json(path, "POST", body, { authorization: `Bearer ${internalSecret}` });

async function waitForApp() {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      if ((await fetch(appUrl)).status < 500) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Next.js integration server did not start");
}

const followedFestivals = ["a", "b", "c", "d"].map((name) => `festival-${name}`);

async function clearRows() {
  await db.notificationDelivery.deleteMany();
  await db.notificationEvent.deleteMany();
  await db.notificationSubscription.deleteMany();
  await db.notificationPreference.deleteMany();
  await db.session.deleteMany();
  await db.user.deleteMany({ where: { adminAuditEntries: { none: {} } } });
  await db.artist.deleteMany({ where: { slug: { startsWith: "canonical453-" } } });
  await db.festival.deleteMany({ where: { slug: { in: followedFestivals } } });
}

test.before(async () => {
  await clearRows();
  await db.festival.createMany({
    data: followedFestivals.map((slug) => ({
      slug,
      name: slug,
      country: "Germany",
      countryCode: "DE",
      officialUrl: `https://${slug}.example.test/`,
      genres: [],
    })),
  });
  provider = http
    .createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      providerCalls.push({ key: request.headers["idempotency-key"], body: JSON.parse(body) });
      if (providerDelay) await new Promise((resolve) => setTimeout(resolve, providerDelay));
      response.statusCode = providerStatus;
      response.end(providerStatus < 400 ? "ok" : "failed");
    })
    .listen(providerPort, "127.0.0.1");
  await once(provider, "listening");
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(appPort)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: "notification-auth-secret-at-least-32-characters",
      APP_URL: appUrl,
      INTERNAL_API_SECRET: internalSecret,
      EMAIL_WEBHOOK_URL: providerUrl,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  app.stdout.on("data", (chunk) => {
    output = `${output}${chunk}`.slice(-8000);
  });
  app.stderr.on("data", (chunk) => {
    output = `${output}${chunk}`.slice(-8000);
  });
  app.on("exit", (code) => {
    if (code && code !== 143) process.stderr.write(`Next exited ${code}:\n${output}\n`);
  });
  await waitForApp();
});

test.after(async () => {
  if (app?.exitCode === null) {
    app.kill("SIGTERM");
    await once(app, "exit");
  }
  await new Promise((resolve) => provider.close(resolve));
  await clearRows();
  await db.$disconnect();
});

test("notification routes and PostgreSQL delivery invariants", async () => {
  const anonymous = new Client();
  assert.equal((await anonymous.json("/api/notifications/preferences")).status, 401);
  assert.equal((await anonymous.json("/api/notifications/subscriptions")).status, 401);
  assert.equal((await anonymous.json("/api/notifications/dispatch", "POST", {})).status, 401);

  const client = new Client();
  assert.equal(
    (
      await client.json("/api/auth/register", "POST", {
        email: "notify@example.com",
        password: "correct horse battery staple",
      })
    ).status,
    201,
  );
  const user = await db.user.findUniqueOrThrow({ where: { email: "notify@example.com" } });
  const unverifiedPreference = {
    festivalId: null,
    eventType: "ARTIST_ADDED",
    channel: "EMAIL",
    frequency: "IMMEDIATE",
    enabled: true,
  };
  assert.equal(
    (await client.json("/api/notifications/preferences", "PUT", unverifiedPreference)).status,
    409,
  );
  assert.equal(
    (await client.json("/api/notifications/status", "POST", { channel: "EMAIL" })).status,
    409,
  );

  const unverifiedEvent = await db.notificationEvent.create({
    data: {
      dedupeKey: "unverified-email",
      festivalId: "notification-test",
      type: "TIMETABLE_PUBLISHED",
      title: "Should not send",
      message: "Unverified",
      occurredAt: new Date(),
    },
  });
  const unverifiedDelivery = await db.notificationDelivery.create({
    data: {
      eventId: unverifiedEvent.id,
      userId: user.id,
      channel: "EMAIL",
      frequency: "IMMEDIATE",
      nextAttemptAt: new Date(),
    },
  });
  await internal("/api/notifications/dispatch", {});
  assert.equal(
    (await db.notificationDelivery.findUniqueOrThrow({ where: { id: unverifiedDelivery.id } }))
      .status,
    "SKIPPED",
  );
  assert.equal(providerCalls.length, 0);

  const verification = await client.json("/api/auth/email-verification/request", "POST", {});
  assert.equal(verification.status, 202);
  assert.equal((await client.json("/api/auth/email-verification/request", "POST", {})).status, 429);
  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0].body.kind, "email-verification");
  assert.equal(providerCalls[0].body.to, "notify@example.com");
  assert.equal(providerCalls[0].body.subject, "Verify your Loud Weekend email");
  const confirmationUrl = mailedLink();
  const storedToken = await db.emailVerificationToken.findFirstOrThrow({
    where: { userId: user.id },
  });
  // Mail scanners and link previews open the link by themselves. A fragment stays in the browser.
  const token = new URLSearchParams(confirmationUrl.hash.slice(1)).get("token");
  for (const path of [
    `${confirmationUrl.pathname}${confirmationUrl.search}`,
    `${confirmPath}?token=${token}`,
  ])
    for (const method of ["HEAD", "GET"]) {
      await anonymous.request(path, { method });
      assert.deepEqual(
        await db.emailVerificationToken.findUnique({ where: { id: storedToken.id } }),
        storedToken,
        `${method} ${confirmationUrl.pathname} keeps the link`,
      );
      const { emailVerifiedAt } = await db.user.findUniqueOrThrow({ where: { id: user.id } });
      assert.equal(emailVerifiedAt, null, `${method} does not confirm the address`);
    }
  assert.ok(token);
  assert.equal(confirmationUrl.href.replace(confirmationUrl.hash, "").includes(token), false);
  assert.notEqual(storedToken.tokenHash, token);
  const foreign = { origin: "https://foreign.example" };
  assert.equal((await anonymous.json(confirmPath, "POST", { token }, foreign)).status, 403);
  assert.equal((await anonymous.json(confirmPath, "POST", {})).status, 400);
  // The mail may be opened on a device without a session.
  const confirmations = await Promise.all([
    anonymous.json(confirmPath, "POST", { token }),
    anonymous.json(confirmPath, "POST", { token }),
  ]);
  assert.deepEqual(confirmations.map((response) => response.status).sort(), [200, 410]);
  assert.equal((await anonymous.json(confirmPath, "POST", { token })).status, 410);
  assert.equal(
    (await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerifiedAt instanceof Date,
    true,
  );
  assert.equal((await (await client.json("/api/auth/me")).json()).user.emailVerified, true);
  providerCalls = [];

  const subscription = { channel: "EMAIL", endpoint: "notify@example.com", enabled: true };
  assert.equal(
    (
      await client.json("/api/notifications/subscriptions", "PUT", subscription, {
        origin: "https://foreign.example",
      })
    ).status,
    403,
  );
  assert.equal(await db.notificationSubscription.count({ where: { userId: user.id } }), 0);
  assert.equal(
    (await client.json("/api/notifications/subscriptions", "PUT", subscription)).status,
    200,
  );
  assert.equal(
    (await client.json("/api/notifications/subscriptions", "PUT", subscription)).status,
    200,
  );
  assert.equal((await client.json("/api/notifications/subscriptions")).status, 200);
  assert.equal(await db.notificationSubscription.count({ where: { userId: user.id } }), 1);

  // A channel test needs no alert preference.
  assert.equal(
    (await client.json("/api/notifications/status", "POST", { channel: "EMAIL" })).status,
    202,
  );
  await internal("/api/notifications/dispatch", {});
  assert.deepEqual(
    providerCalls.map((call) => call.body.subject),
    ["Loud Weekend test"],
  );

  const global = {
    festivalId: null,
    eventType: "ARTIST_ADDED",
    channel: "EMAIL",
    frequency: "IMMEDIATE",
    enabled: true,
  };
  const concurrent = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      client.json("/api/notifications/preferences", "PUT", {
        ...global,
        frequency: index % 2 ? "DAILY" : "IMMEDIATE",
      }),
    ),
  );
  assert.ok(concurrent.every((response) => response.status === 200));
  assert.equal(
    await db.notificationPreference.count({
      where: { userId: user.id, festivalId: null, eventType: "ARTIST_ADDED", channel: "EMAIL" },
    }),
    1,
  );
  assert.equal(
    (
      await client.json("/api/notifications/preferences", "PUT", {
        ...global,
        frequency: "IMMEDIATE",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await client.json("/api/notifications/preferences", "PUT", {
        ...global,
        festivalId: "festival-a",
      })
    ).status,
    200,
  );
  assert.equal(await db.notificationPreference.count({ where: { userId: user.id } }), 2);
  assert.equal((await client.json("/api/notifications/preferences")).status, 200);
  for (const festivalId of ["festival-misspelled", "festival-a:2031"]) {
    const save = (enabled) =>
      client.json("/api/notifications/preferences", "PUT", { ...global, festivalId, enabled });
    assert.equal((await save(true)).status, 400);
    assert.equal(await db.notificationPreference.count({ where: { festivalId } }), 0);
    assert.equal(
      (await save(false)).status,
      200,
      "an alert of a deleted festival can be turned off",
    );
    await db.notificationPreference.deleteMany({ where: { festivalId } });
  }

  // Preferences hold the festival slug; published events carry its edition.
  const event = {
    dedupeKey: "lineup:festival-a:artist-1",
    festivalId: "festival-a:2027",
    type: "ARTIST_ADDED",
    title: "Artist added",
    message: "Artist One",
    occurredAt: new Date(),
  };
  await recordChange(event, databaseOf(db));
  await recordChange(event, databaseOf(db));
  assert.equal(await db.notificationEvent.count({ where: { dedupeKey: event.dedupeKey } }), 1);
  assert.equal(
    await db.notificationDelivery.count({ where: { event: { dedupeKey: event.dedupeKey } } }),
    1,
  );

  await client.json("/api/notifications/preferences", "PUT", {
    festivalId: "festival-b",
    eventType: "ARTIST_ADDED",
    channel: "EMAIL",
    frequency: "DAILY",
    enabled: true,
  });
  await client.json("/api/notifications/preferences", "PUT", {
    festivalId: "festival-c",
    eventType: "ARTIST_ADDED",
    channel: "EMAIL",
    frequency: "WEEKLY",
    enabled: true,
  });
  const before = Date.now();
  await recordChange(
    { ...event, dedupeKey: "daily", festivalId: "festival-b:2027" },
    databaseOf(db),
  );
  await recordChange(
    { ...event, dedupeKey: "weekly", festivalId: "festival-c:2027" },
    databaseOf(db),
  );
  const daily = await db.notificationDelivery.findFirstOrThrow({
    where: { event: { dedupeKey: "daily" }, frequency: "DAILY" },
  });
  const weekly = await db.notificationDelivery.findFirstOrThrow({
    where: { event: { dedupeKey: "weekly" }, frequency: "WEEKLY" },
  });
  assert.ok(
    daily.nextAttemptAt.getTime() > before &&
      daily.nextAttemptAt.getTime() - before < 2 * 86_400_000,
  );
  assert.equal(daily.nextAttemptAt.getUTCHours(), 8);
  assert.ok(weekly.nextAttemptAt.getTime() > before);
  assert.ok(weekly.nextAttemptAt.getTime() - before <= 7 * 86_400_000);
  assert.equal(weekly.nextAttemptAt.getUTCDay(), 1);
  assert.equal(weekly.nextAttemptAt.getUTCHours(), 8);

  providerCalls = [];
  providerDelay = 250;
  const dispatches = await Promise.all([
    internal("/api/notifications/dispatch", {}),
    internal("/api/notifications/dispatch", {}),
  ]);
  assert.ok(dispatches.every((response) => response.status === 200));
  assert.equal(providerCalls.length, 1);
  const sent = await db.notificationDelivery.findFirstOrThrow({
    where: { event: { dedupeKey: event.dedupeKey } },
  });
  assert.equal(sent.status, "SENT");
  assert.equal(sent.attempts, 1);
  assert.equal(providerCalls[0].key, sent.id);
  providerDelay = 0;

  await db.notificationDelivery.updateMany({
    where: { frequency: "DAILY" },
    data: { nextAttemptAt: new Date(0) },
  });
  providerStatus = 503;
  const retryResponse = await internal("/api/notifications/dispatch", { frequency: "DAILY" });
  assert.equal(retryResponse.status, 200);
  let retry = await db.notificationDelivery.findFirstOrThrow({
    where: { event: { dedupeKey: "daily" }, frequency: "DAILY" },
  });
  assert.equal(retry.status, "PENDING");
  assert.equal(retry.attempts, 1);
  assert.ok(retry.nextAttemptAt.getTime() >= Date.now() + 100_000);
  await db.notificationDelivery.update({
    where: { id: retry.id },
    data: { attempts: 28, nextAttemptAt: new Date(0) },
  });
  await internal("/api/notifications/dispatch", { frequency: "DAILY" });
  retry = await db.notificationDelivery.findUniqueOrThrow({ where: { id: retry.id } });
  assert.equal(retry.status, "FAILED");
  assert.equal(retry.attempts, 29);

  await client.json("/api/notifications/preferences", "PUT", {
    festivalId: "festival-d",
    eventType: "ARTIST_ADDED",
    channel: "WEB_PUSH",
    frequency: "IMMEDIATE",
    enabled: true,
  });
  await recordChange(
    { ...event, dedupeKey: "skip", festivalId: "festival-d:2027" },
    databaseOf(db),
  );
  const callsBeforeSkip = providerCalls.length;
  await internal("/api/notifications/dispatch", { frequency: "IMMEDIATE" });
  const skipped = await db.notificationDelivery.findFirstOrThrow({
    where: { event: { dedupeKey: "skip" }, channel: "WEB_PUSH" },
  });
  assert.equal(skipped.status, "SKIPPED");
  assert.equal(
    providerCalls.slice(callsBeforeSkip).some((call) => call.key === skipped.id),
    false,
  );
});

test("the confirmation mail is in the language of the account", async () => {
  providerStatus = 200;
  for (const [language, subject, text] of [
    [
      "de",
      "Bestätige deine E-Mail-Adresse für Loud Weekend",
      "Bestätige diese Adresse innerhalb von 30 Minuten:",
    ],
    [
      "ru",
      "Подтвердите адрес почты для Loud Weekend",
      "Подтвердите этот адрес в течение 30 минут:",
    ],
  ]) {
    const client = new Client();
    const email = `mail-${language}@example.test`;
    const account = { email, password: "correct horse battery staple" };
    assert.equal((await client.json("/api/auth/register", "POST", account)).status, 201);
    await db.user.update({ where: { email }, data: { language } });
    const requested = await client.json("/api/auth/email-verification/request", "POST", {});
    assert.equal(requested.status, 202);
    const { body } = providerCalls.at(-1);
    assert.deepEqual([body.to, body.subject], [email, subject]);
    assert.equal(body.text, `${text} ${mailedLink()}`);
    const token = new URLSearchParams(mailedLink().hash.slice(1)).get("token");
    assert.equal((await client.json(confirmPath, "POST", { token })).status, 200);
  }
});

test("a silent mail relay ends the request, and a link that arrives later still works", async () => {
  const client = new Client();
  const email = "silent-relay@example.test";
  const password = "correct horse battery staple";
  assert.equal((await client.json("/api/auth/register", "POST", { email, password })).status, 201);
  const requestMail = () => client.json("/api/auth/email-verification/request", "POST", {});
  providerStatus = 200;
  providerDelay = 20_000;
  const started = Date.now();
  const unanswered = await requestMail();
  providerDelay = 0;
  assert.ok(Date.now() - started < 15_000, "the wait has a limit");
  assert.equal(unanswered.status, 502);
  assert.match((await unanswered.json()).error, /may still arrive/);
  const token = new URLSearchParams(mailedLink().hash.slice(1)).get("token");

  // A second mail does not replace the first link while that one is valid.
  await db.emailVerificationToken.updateMany({
    where: { user: { email } },
    data: { createdAt: new Date(Date.now() - 120_000) },
  });
  assert.equal((await requestMail()).status, 202);
  assert.equal((await client.json(confirmPath, "POST", { token })).status, 200);
  assert.equal((await (await client.json("/api/auth/me")).json()).user.emailVerified, true);
  assert.equal(await db.emailVerificationToken.count({ where: { user: { email } } }), 0);
});

test("canonical artist scope API validates identity, ownership, opt-in, concurrency and private export", async () => {
  const client = new Client();
  assert.equal(
    (
      await client.json("/api/auth/register", "POST", {
        email: "canonical453@example.test",
        password: "correct horse battery staple",
      })
    ).status,
    201,
  );
  const user = await db.user.findUniqueOrThrow({ where: { email: "canonical453@example.test" } });
  const artist = await db.artist.create({
    data: {
      slug: "canonical453-fixture",
      name: "Canonical453 Artist",
      aliases: ["Canonical453 Alias"],
      genres: [],
      identityState: "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  const unresolved = await db.artist.create({
    data: {
      slug: "canonical453-unknown",
      name: "Canonical453 Unknown",
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  const preference = {
    artistId: artist.id,
    festivalId: null,
    eventType: "ARTIST_ADDED",
    channel: "EMAIL",
    frequency: "DAILY",
    enabled: true,
  };
  assert.equal((await new Client().json("/api/notifications/artists?q=Canonical453")).status, 401);
  const search = await client.json("/api/notifications/artists?q=Canonical453");
  assert.match(search.headers.get("cache-control"), /private, no-store/);
  const literalSearch = await client.json("/api/notifications/artists?q=%25%25");
  assert.deepEqual((await literalSearch.json()).artists, []);
  const aliasSearch = await client.json("/api/notifications/artists?q=453%20al");
  assert.deepEqual(
    (await aliasSearch.json()).artists.map((a) => a.id),
    [artist.id],
  );
  assert.deepEqual(
    (await search.json()).artists.map((a) => a.id),
    [artist.id],
  );
  assert.equal(
    (await client.json("/api/notifications/preferences", "PUT", preference)).status,
    409,
  );
  await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
  for (const invalid of [
    { artistId: "not-a-canonical-id" },
    { artistId: unresolved.id },
    { festivalId: "restricted-festival" },
    { eventType: "ARTIST_CANCELLED" },
  ])
    assert.equal(
      (await client.json("/api/notifications/preferences", "PUT", { ...preference, ...invalid }))
        .status,
      400,
    );
  assert.equal(
    (
      await client.json("/api/notifications/preferences", "PUT", preference, {
        origin: "https://foreign.example",
      })
    ).status,
    403,
  );
  const writes = await Promise.all(
    Array.from({ length: 5 }, () =>
      client.json("/api/notifications/preferences", "PUT", preference),
    ),
  );
  assert.ok(writes.every((r) => r.status === 200));
  assert.equal(await db.artistWatch.count({ where: { userId: user.id, artistId: artist.id } }), 1);
  const saved = (await (await client.json("/api/notifications/preferences")).json()).preferences[0];
  assert.equal(saved.artist.slug, artist.slug);
  const exported = await client.json("/api/auth/export", "POST", {});
  assert.match(exported.headers.get("cache-control"), /private, no-store/);
  const exportData = (await exported.json()).account;
  assert.equal(exportData.artistWatches[0].artistId, artist.id);
  assert.equal(exportData.artistWatches[0].activatedAt, saved.activatedAt);
  const festivalPreference = await db.notificationPreference.create({
    data: { userId: user.id, eventType: "FESTIVAL_DATE_MOVED", channel: "EMAIL" },
  });
  const nextExport = (await (await client.json("/api/auth/export", "POST", {})).json()).account;
  assert.equal(
    nextExport.notificationPreferences[0].activatedAt,
    festivalPreference.activatedAt.toISOString(),
  );
  const other = new Client();
  await other.json("/api/auth/register", "POST", {
    email: "canonical453-other@example.test",
    password: "correct horse battery staple",
  });
  assert.equal(
    (await other.json("/api/notifications/preferences", "DELETE", { id: saved.id })).status,
    404,
  );
  // Becoming ambiguous does not trap a user in an enabled subscription.
  await db.artist.update({ where: { id: artist.id }, data: { identityState: "AMBIGUOUS" } });
  assert.equal(
    (await client.json("/api/notifications/preferences", "PUT", { ...preference, enabled: false }))
      .status,
    200,
  );
  assert.equal(
    (await client.json("/api/notifications/preferences", "DELETE", { id: saved.id })).status,
    200,
  );
  assert.equal(await db.artistWatch.count({ where: { userId: user.id } }), 0);
  await db.user.delete({ where: { id: user.id } });
  assert.equal(await db.notificationDelivery.count({ where: { userId: user.id } }), 0);
});

test("the artist search accepts plain spellings and offers the closest linked artists", async () => {
  const client = new Client();
  const account = { email: "accents453@example.test", password: "correct horse battery staple" };
  assert.equal((await client.json("/api/auth/register", "POST", account)).status, 201);
  const add = (slug, name, data) =>
    db.artist.create({
      data: {
        slug: `canonical453-${slug}`,
        name,
        genres: [],
        identityState: "LINKED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        ...data,
      },
    });
  const search = async (query) => {
    const path = `/api/notifications/artists?q=${encodeURIComponent(query)}`;
    return (await (await client.json(path)).json()).artists;
  };
  const exact = await add("exact", "Motörhead453", { aliases: ["Élan453"], origin: "Germany" });
  const partial = await add("partial", "A Motörhead453 Tribute");
  const letters = await add("letters", "Søren453 Strauß");
  await add("unlinked", "Motörhead453 Unlinked", { identityState: "UNRESOLVED" });
  for (const [query, expected] of [
    ["motorhead453", [exact, partial]],
    ["soren453 strauss", [letters]],
    ["elan453", [exact]],
  ])
    assert.deepEqual(
      await search(query),
      expected.map(({ id, name, slug, origin }) => ({ id, name, slug, origin })),
      query,
    );
  for (let index = 0; index < 21; index += 1) await add(`many-${index}`, `Many453 ${index}`);
  assert.equal((await search("many453")).length, 20);
  assert.equal((await search("m".repeat(101))).length, 0);
});

test("stored subscriptions and channel tests of one account stay bounded", async () => {
  const client = new Client();
  const email = "bounded-notifications@example.test";
  await client.json("/api/auth/register", "POST", {
    email,
    password: "correct horse battery staple",
  });
  const user = await db.user.update({ where: { email }, data: { emailVerifiedAt: new Date() } });
  const enroll = (channel, endpoint, metadata) =>
    client.json("/api/notifications/subscriptions", "PUT", { channel, endpoint, metadata });
  const stored = async (channel) =>
    (
      await db.notificationSubscription.findMany({
        where: { userId: user.id, channel },
        orderBy: { updatedAt: "asc" },
      })
    ).map((item) => item.endpoint);
  const browser = (index) => `https://fcm.googleapis.com/wp/${index}`;
  const p256dh = createECDH("prime256v1").generateKeys("base64url");
  const keys = { p256dh, auth: "a".repeat(22) };
  const enrollBrowser = (index) => enroll("WEB_PUSH", browser(index), { keys });

  // The largest browser subscription that the endpoint limit allows.
  const endpoint = browser("x".repeat(2048 - browser("").length));
  const largest = await enroll("WEB_PUSH", endpoint, { endpoint, expirationTime: null, keys });
  assert.equal(largest.status, 200);
  assert.equal((await enroll("WEB_PUSH", browser(0), { junk: "x".repeat(5000) })).status, 400);
  assert.equal((await enroll("WEB_PUSH", browser(0))).status, 422, "no keys");
  for (const other of [
    "http://fcm.googleapis.com/wp/0",
    "https://localhost/",
    "https://example.test/",
  ])
    assert.equal((await enroll("WEB_PUSH", other, { keys })).status, 422, other);
  assert.deepEqual(await stored("WEB_PUSH"), [endpoint]);

  // A Telegram chat connects through the bot, not through this route.
  await db.notificationSubscription.create({
    data: { userId: user.id, channel: "TELEGRAM", endpoint: "1001", confirmedAt: new Date() },
  });
  for (let index = 1; index <= 10; index += 1)
    assert.equal((await enrollBrowser(index)).status, 200);
  assert.equal((await enrollBrowser(1)).status, 200);
  assert.equal((await enrollBrowser(11)).status, 200);
  assert.deepEqual(await stored("WEB_PUSH"), [3, 4, 5, 6, 7, 8, 9, 10, 1, 11].map(browser));
  assert.deepEqual(await stored("TELEGRAM"), ["1001"]);
  await Promise.all(Array.from({ length: 12 }, (_, index) => enrollBrowser(index)));
  assert.equal((await stored("WEB_PUSH")).length, 10);

  const channelTest = (channel) => client.json("/api/notifications/status", "POST", { channel });
  assert.equal((await channelTest("TELEGRAM")).status, 503, "no bot is configured");
  const parallel = await Promise.all(Array.from({ length: 5 }, () => channelTest("EMAIL")));
  assert.deepEqual(parallel.map((response) => response.status).sort(), [202, 429, 429, 429, 429]);
  const queued = { where: { userId: user.id } };
  assert.equal(await db.notificationDelivery.count(queued), 1);
  await db.notificationEvent.updateMany({
    where: { deliveries: { some: { userId: user.id } } },
    data: { occurredAt: new Date(Date.now() - 61_000) },
  });
  assert.equal((await channelTest("EMAIL")).status, 202);
  assert.equal(await db.notificationDelivery.count(queued), 2);
});

test("a browser that two accounts enable at the same time belongs to one of them", async () => {
  const accounts = await Promise.all(
    ["first", "second"].map(async (name) => {
      const client = new Client();
      const email = `${name}-browser-owner@example.test`;
      const password = "correct horse battery staple";
      await client.json("/api/auth/register", "POST", { email, password });
      return client;
    }),
  );
  const p256dh = createECDH("prime256v1").generateKeys("base64url");
  const metadata = { keys: { p256dh, auth: "a".repeat(22) } };
  const endpoints = Array.from(
    { length: 10 },
    (_, index) => `https://fcm.googleapis.com/wp/shared-${index}`,
  );
  for (const endpoint of endpoints) {
    const answers = await Promise.all(
      accounts.map((client) =>
        client.json("/api/notifications/subscriptions", "PUT", {
          channel: "WEB_PUSH",
          endpoint,
          metadata,
        }),
      ),
    );
    assert.deepEqual(
      answers.map(({ status }) => status),
      [200, 200],
    );
    assert.equal(await db.notificationSubscription.count({ where: { endpoint } }), 1, endpoint);
  }
});

test("browser push ends with the session of its browser", async () => {
  const password = "correct horse battery staple";
  const email = "ended-session@example.test";
  const [client, neighbor] = [new Client(), new Client()];
  await client.json("/api/auth/register", "POST", { email, password });
  await neighbor.json("/api/auth/register", "POST", { email: `neighbor-${email}`, password });
  const p256dh = createECDH("prime256v1").generateKeys("base64url");
  const metadata = { keys: { p256dh, auth: "a".repeat(22) } };
  const [here, elsewhere, neighbors] = ["here", "elsewhere", "neighbors"].map(
    (name) => `https://fcm.googleapis.com/wp/${name}`,
  );
  const enroll = async (account, endpoint) => {
    const subscription = { channel: "WEB_PUSH", endpoint, metadata };
    const answer = await account.json("/api/notifications/subscriptions", "PUT", subscription);
    assert.equal(answer.status, 200);
  };
  const { id: userId } = await db.user.findUniqueOrThrow({ where: { email } });
  await db.notificationSubscription.create({
    data: { userId, channel: "TELEGRAM", endpoint: "1002", confirmedAt: new Date() },
  });
  const stored = async (address) =>
    (await db.notificationSubscription.findMany({ where: { user: { email: address } } }))
      .map(({ endpoint }) => endpoint)
      .sort();
  await enroll(client, here);
  await enroll(neighbor, neighbors);

  for (const [path, method, body] of [
    ["/api/auth/sessions", "DELETE", {}],
    ["/api/auth/password", "PUT", { password }],
  ]) {
    await enroll(client, elsewhere);
    const kept = { ...body, pushEndpoint: here };
    assert.equal((await client.json(path, method, kept)).status, 204);
    assert.deepEqual(await stored(email), ["1002", here], path);
  }
  await enroll(client, elsewhere);
  const signOut = (body) => client.json("/api/auth/logout", "POST", body);
  assert.equal((await signOut({ pushEndpoint: here })).status, 204);
  assert.deepEqual(await stored(email), ["1002", elsewhere]);

  // A browser without push, and an address that another account enabled.
  for (const body of [undefined, { pushEndpoint: neighbors }]) {
    await client.json("/api/auth/login", "POST", { email, password });
    assert.equal((await signOut(body)).status, 204);
    assert.equal((await client.json("/api/auth/me")).status, 401);
  }
  assert.deepEqual(await stored(email), ["1002", elsewhere]);
  assert.deepEqual(await stored(`neighbor-${email}`), [neighbors]);

  // This browser has no push, so every stored browser is another one.
  await client.json("/api/auth/login", "POST", { email, password });
  assert.equal((await client.json("/api/auth/sessions", "DELETE")).status, 204);
  assert.deepEqual(await stored(email), ["1002"]);

  // Another browser enables push while this one signs it out. It was still signed in when it asked.
  const other = new Client();
  await other.json("/api/auth/login", "POST", { email, password });
  const waiting = async (count) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const rows = await db.$queryRaw`SELECT DISTINCT pid FROM pg_locks WHERE NOT granted`;
      if (rows.length >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`${count} requests should wait for the account`);
  };
  const [signedOut, late] = await db
    .$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${userId} FOR UPDATE`;
        const first = client.json("/api/auth/sessions", "DELETE");
        await waiting(1);
        const subscription = { channel: "WEB_PUSH", endpoint: elsewhere, metadata };
        const second = other.json("/api/notifications/subscriptions", "PUT", subscription);
        await waiting(2);
        return [first, second];
      },
      { timeout: 20_000 },
    )
    .then((requests) => Promise.all(requests));
  assert.deepEqual([signedOut.status, late.status], [204, 401]);
  assert.deepEqual(await stored(email), ["1002"]);
});
