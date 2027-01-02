import assert from "node:assert/strict";
import { createECDH, randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { database } from "../lib/database.ts";
import { db } from "./support/db.ts";
import { recordChange } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { callRoute, signedInClient, SiteClient } from "./support/site-client.ts";
import { waitingLocks } from "./support/waiting-locks.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const password = "correct horse battery staple";
const confirmPath = "/api/auth/email-verification/confirm/";
const preferencesPath = "/api/notifications/preferences";
const subscriptionsPath = "/api/notifications/subscriptions";
const foreignOrigin = { origin: "https://foreign.example" };
const internalSecret = "synthetic-internal-secret";
const address = (name) => `${name}-${randomUUID()}@example.test`;
const verified = (name) => signedInClient({ email: address(name), emailVerifiedAt: new Date() });

/** Every mail that the relay has accepted. */
const mails = [];
const relay = http.createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  mails.push(JSON.parse(body));
  if (!relay.silent) response.end("ok");
});
const festivals = ["a", "b", "c", "d"].map((name) => `festival-${name}-${randomUUID()}`);

test.before(async () => {
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  process.env.EMAIL_WEBHOOK_URL = `http://127.0.0.1:${relay.address().port}`;
  process.env.INTERNAL_API_SECRET = internalSecret;
  await db.festival.createMany({
    data: festivals.map((slug) => ({
      slug,
      name: slug,
      country: "Germany",
      countryCode: "DE",
      officialUrl: `https://${slug}.example.test/`,
      genres: [],
    })),
  });
});
test.after(async () => {
  relay.closeAllConnections();
  relay.close();
  await db.$disconnect();
});

const dispatch = (secret = internalSecret) =>
  callRoute("/api/notifications/dispatch", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: "{}",
  });
const requestMail = (client) => client.json("/api/auth/email-verification/request", "POST", {});
const isVerified = async (client) =>
  (await (await client.json("/api/auth/me")).json()).user.emailVerified;
const lastMail = (email) => mails.findLast(({ to }) => to === email);
const mailedLink = (email) => new URL(lastMail(email).text.match(/https?:\/\/\S+/)[0]);
const mailedToken = (email) => new URLSearchParams(mailedLink(email).hash.slice(1)).get("token");

const artistAdded = {
  festivalId: null,
  eventType: "ARTIST_ADDED",
  channel: "EMAIL",
  frequency: "IMMEDIATE",
  enabled: true,
};
const savePreference = (client, changes = {}, headers) =>
  client.json(preferencesPath, "PUT", { ...artistAdded, ...changes }, headers);

const browser = (name) => `https://fcm.googleapis.com/wp/${name}`;
const p256dh = createECDH("prime256v1").generateKeys("base64url");
const keys = { p256dh, auth: "a".repeat(22) };
const enroll = (client, endpoint, metadata = { keys }) =>
  client.json(subscriptionsPath, "PUT", { channel: "WEB_PUSH", endpoint, metadata });
const endpoints = async (where) =>
  (await db.notificationSubscription.findMany({ where, orderBy: { updatedAt: "asc" } })).map(
    ({ endpoint }) => endpoint,
  );

test("nobody reads or sends notifications without an account or the internal secret", async () => {
  const anonymous = new SiteClient();
  assert.equal((await anonymous.json(preferencesPath)).status, 401);
  assert.equal((await anonymous.json(subscriptionsPath)).status, 401);
  assert.equal((await dispatch("")).status, 401);
});

test("an unconfirmed address gets neither alerts nor a channel test", async () => {
  const { client, user } = await signedInClient({ email: address("unverified") });
  assert.equal((await savePreference(client)).status, 409);
  const channelTest = await client.json("/api/notifications/status", "POST", { channel: "EMAIL" });
  assert.equal(channelTest.status, 409);
  const { id } = await db.notificationDelivery.create({
    data: {
      user: { connect: { id: user.id } },
      channel: "EMAIL",
      frequency: "IMMEDIATE",
      nextAttemptAt: new Date(),
      event: {
        create: {
          dedupeKey: `unverified-${randomUUID()}`,
          festivalId: "notification-test",
          type: "TIMETABLE_PUBLISHED",
          title: "Should not send",
          message: "Unverified",
          occurredAt: new Date(),
        },
      },
    },
  });
  await dispatch();
  const { status } = await db.notificationDelivery.findUniqueOrThrow({ where: { id } });
  assert.equal(status, "SKIPPED");
  assert.equal(lastMail(user.email), undefined);
});

test("only a click on the mailed link confirms the address, and only once", async () => {
  const { client, user } = await signedInClient({ email: address("confirm") });
  const where = { userId: user.id };
  assert.equal((await requestMail(client)).status, 202);
  assert.equal((await requestMail(client)).status, 429);
  const { kind, subject } = lastMail(user.email);
  assert.deepEqual([kind, subject], ["email-verification", "Verify your Loud Weekend email"]);
  const stored = await db.emailVerificationToken.findFirstOrThrow({ where });
  const token = mailedToken(user.email);
  assert.ok(token);
  assert.notEqual(stored.tokenHash, token);
  // Mail scanners and link previews open the link by themselves. A fragment stays in the browser.
  const link = mailedLink(user.email);
  assert.equal(link.href.replace(link.hash, "").includes(token), false);
  const anonymous = new SiteClient();
  for (const method of ["HEAD", "GET"]) {
    await anonymous.request(`${confirmPath}?token=${token}`, { method });
    assert.deepEqual(await db.emailVerificationToken.findFirst({ where }), stored, method);
    assert.equal(await isVerified(client), false, method);
  }
  const confirm = (body, headers) => anonymous.json(confirmPath, "POST", body, headers);
  assert.equal((await confirm({ token }, foreignOrigin)).status, 403);
  assert.equal((await confirm({})).status, 400);
  // The mail may be opened on a device without a session.
  const answers = await Promise.all([confirm({ token }), confirm({ token })]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 410]);
  assert.equal((await confirm({ token })).status, 410);
  assert.equal(await isVerified(client), true);
});

for (const [language, subject, text] of [
  [
    "de",
    "Bestätige deine E-Mail-Adresse für Loud Weekend",
    "Bestätige diese Adresse innerhalb von 30 Minuten:",
  ],
  ["ru", "Подтвердите адрес почты для Loud Weekend", "Подтвердите этот адрес в течение 30 минут:"],
])
  test(`the confirmation mail is in the language of the account: ${language}`, async () => {
    const { client, user } = await signedInClient({ email: address(language), language });
    assert.equal((await requestMail(client)).status, 202);
    const mail = lastMail(user.email);
    assert.equal(mail.subject, subject);
    assert.equal(mail.text, `${text} ${mailedLink(user.email)}`);
  });

test("a silent mail relay ends the request, and a link that arrives later still works", async (t) => {
  const { client, user } = await signedInClient({ email: address("silent-relay") });
  relay.silent = true;
  const limit = t.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    assert.ok(ms <= 10_000, "the wait has a limit");
    // The relay has the mail, but its answer does not come.
    const check = setInterval(() => {
      if (!lastMail(user.email)) return;
      clearInterval(check);
      controller.abort(new DOMException("The wait is over", "TimeoutError"));
    }, 5);
    return controller.signal;
  });
  const unanswered = await requestMail(client);
  relay.silent = false;
  assert.equal(limit.mock.callCount(), 1);
  limit.mock.restore();
  assert.equal(unanswered.status, 502);
  assert.match((await unanswered.json()).error, /may still arrive/);
  const token = mailedToken(user.email);
  // A second mail does not replace the first link while that one is valid.
  const where = { userId: user.id };
  const createdAt = new Date(Date.now() - 120_000);
  await db.emailVerificationToken.updateMany({ where, data: { createdAt } });
  assert.equal((await requestMail(client)).status, 202);
  assert.equal((await client.json(confirmPath, "POST", { token })).status, 200);
  assert.equal(await isVerified(client), true);
  assert.equal(await db.emailVerificationToken.count({ where }), 0);
});

test("a repeated subscription is stored once, and a foreign page stores none", async () => {
  const { client, user } = await verified("subscription");
  const count = () => db.notificationSubscription.count({ where: { userId: user.id } });
  const subscription = { channel: "EMAIL", endpoint: user.email, enabled: true };
  const save = (headers) => client.json(subscriptionsPath, "PUT", subscription, headers);
  assert.equal((await save(foreignOrigin)).status, 403);
  assert.equal(await count(), 0);
  assert.equal((await save()).status, 200);
  assert.equal((await save()).status, 200);
  assert.equal((await client.json(subscriptionsPath)).status, 200);
  assert.equal(await count(), 1);
});

test("a channel test is sent without an alert preference", async () => {
  const { client, user } = await verified("channel-test");
  const answer = await client.json("/api/notifications/status", "POST", { channel: "EMAIL" });
  assert.equal(answer.status, 202);
  assert.equal((await dispatch()).status, 200);
  assert.equal(lastMail(user.email).subject, "Loud Weekend test");
});

test("parallel changes of one preference leave one row, and a festival has its own", async () => {
  const { client, user } = await verified("preferences");
  const count = () => db.notificationPreference.count({ where: { userId: user.id } });
  const answers = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      savePreference(client, { frequency: index % 2 ? "DAILY" : "IMMEDIATE" }),
    ),
  );
  assert.ok(answers.every(({ status }) => status === 200));
  assert.equal(await count(), 1);
  assert.equal((await savePreference(client, { festivalId: festivals[0] })).status, 200);
  assert.equal(await count(), 2);
  assert.equal((await client.json(preferencesPath)).status, 200);
});

for (const [name, festivalId] of [
  ["a misspelled festival", "festival-misspelled"],
  ["an edition", `${festivals[0]}:2031`],
])
  test(`an alert for ${name} can only be turned off`, async () => {
    const { client, user } = await verified("unknown-festival");
    assert.equal((await savePreference(client, { festivalId })).status, 400);
    const where = { userId: user.id, festivalId };
    assert.equal(await db.notificationPreference.count({ where }), 0);
    // For example after the festival was deleted.
    assert.equal((await savePreference(client, { festivalId, enabled: false })).status, 200);
  });

test("a change is queued once for each follower, at the time of their digest", async () => {
  const { client, user } = await verified("digest-times");
  const [, daily, weekly, push] = festivals;
  await savePreference(client, { festivalId: daily, frequency: "DAILY" });
  await savePreference(client, { festivalId: weekly, frequency: "WEEKLY" });
  await savePreference(client, { festivalId: push, channel: "WEB_PUSH" });
  const before = Date.now();
  // Preferences hold the festival slug; published events carry its edition.
  for (const slug of [daily, daily, weekly, push])
    await recordChange(
      {
        dedupeKey: `lineup:${slug}`,
        festivalId: `${slug}:2027`,
        type: "ARTIST_ADDED",
        title: "Artist added",
        message: "Artist One",
        occurredAt: new Date(),
      },
      database,
    );
  await dispatch();
  const deliveries = await db.notificationDelivery.findMany({
    where: { userId: user.id },
    include: { event: true },
  });
  assert.equal(deliveries.length, 3);
  const of = (slug) => deliveries.find(({ event }) => event.dedupeKey === `lineup:${slug}`);
  const wait = ({ nextAttemptAt }) => (nextAttemptAt.getTime() - before) / 86_400_000;
  assert.equal(of(daily).nextAttemptAt.getUTCHours(), 8);
  assert.ok(wait(of(daily)) > 0 && wait(of(daily)) < 2);
  assert.equal(of(weekly).nextAttemptAt.getUTCHours(), 8);
  assert.equal(of(weekly).nextAttemptAt.getUTCDay(), 1);
  assert.ok(wait(of(weekly)) > 0 && wait(of(weekly)) <= 7);
  assert.equal(of(push).status, "SKIPPED", "no browser is enrolled");
});

const addArtist = (name, data) =>
  db.artist.create({
    data: {
      slug: randomUUID(),
      name,
      genres: [],
      identityState: "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      ...data,
    },
  });

test("an alert for an artist needs a linked artist and a confirmed address", async () => {
  const { client, user } = await signedInClient({ email: address("artist-alert") });
  const { id: artistId } = await addArtist("Followed");
  const unresolved = await addArtist("Unresolved", { identityState: "UNRESOLVED" });
  assert.equal((await savePreference(client, { artistId })).status, 409);
  await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
  for (const invalid of [
    { artistId: "not-a-canonical-id" },
    { artistId: unresolved.id },
    { festivalId: "restricted-festival" },
    { eventType: "ARTIST_CANCELLED" },
  ])
    assert.equal((await savePreference(client, { artistId, ...invalid })).status, 400);
  assert.equal((await savePreference(client, { artistId }, foreignOrigin)).status, 403);
  const writes = await Promise.all(
    Array.from({ length: 5 }, () => savePreference(client, { artistId })),
  );
  assert.ok(writes.every(({ status }) => status === 200));
  assert.equal(await db.artistWatch.count({ where: { userId: user.id, artistId } }), 1);
});

test("only its owner ends an alert for an artist, also when the artist became ambiguous", async () => {
  const { client, user } = await verified("artist-owner");
  const { client: other } = await verified("artist-stranger");
  const artist = await addArtist("Ambiguous later");
  await savePreference(client, { artistId: artist.id });
  const [saved] = (await (await client.json(preferencesPath)).json()).preferences;
  assert.equal(saved.artist.slug, artist.slug);
  const end = (by) => by.json(preferencesPath, "DELETE", { id: saved.id });
  assert.equal((await end(other)).status, 404);
  await db.artist.update({ where: { id: artist.id }, data: { identityState: "AMBIGUOUS" } });
  const off = await savePreference(client, { artistId: artist.id, enabled: false });
  assert.equal(off.status, 200);
  assert.equal((await end(client)).status, 200);
  assert.equal(await db.artistWatch.count({ where: { userId: user.id } }), 0);
});

test("the private export contains the alerts with their dates", async () => {
  const { client, user } = await verified("export");
  const { id: artistId } = await addArtist("Exported");
  await savePreference(client, { artistId });
  const { activatedAt } = await db.notificationPreference.create({
    data: { userId: user.id, eventType: "FESTIVAL_DATE_MOVED", channel: "EMAIL" },
  });
  const watch = await db.artistWatch.findFirstOrThrow({ where: { userId: user.id } });
  const exported = await client.json("/api/auth/export", "POST", {});
  assert.match(exported.headers.get("cache-control"), /private, no-store/);
  const { artistWatches, notificationPreferences } = (await exported.json()).account;
  assert.equal(artistWatches[0].artistId, artistId);
  assert.equal(artistWatches[0].activatedAt, watch.activatedAt.toISOString());
  assert.equal(notificationPreferences[0].activatedAt, activatedAt.toISOString());
});

test("the artist search accepts plain spellings and offers the closest linked artists", async () => {
  const { client } = await verified("search");
  const answer = (query) =>
    client.json(`/api/notifications/artists?q=${encodeURIComponent(query)}`);
  const search = async (query) => (await (await answer(query)).json()).artists;
  // The names of this run only, because artists of earlier runs may remain.
  const run = randomUUID().slice(0, 8);
  const aliases = [`Élan${run}`];
  const exact = await addArtist(`Motörhead${run}`, { aliases, origin: "Germany" });
  const partial = await addArtist(`A Motörhead${run} Tribute`);
  const letters = await addArtist(`Søren${run} Strauß`);
  await addArtist(`Motörhead${run} Unlinked`, { identityState: "UNRESOLVED" });
  for (const [query, expected] of [
    [`motorhead${run}`, [exact, partial]],
    [`soren${run} strauss`, [letters]],
    [`elan${run}`, [exact]],
    ["%%", []],
  ])
    assert.deepEqual(
      await search(query),
      expected.map(({ id, name, slug, origin }) => ({ id, name, slug, origin })),
      query,
    );
  await db.artist.createMany({
    data: Array.from({ length: 21 }, (_, index) => ({
      slug: randomUUID(),
      name: `Many${run} ${index}`,
      identityState: "LINKED",
      recentSetlists: [],
      freshness: {},
    })),
  });
  assert.equal((await search(`many${run}`)).length, 20);
  assert.equal((await search("m".repeat(101))).length, 0);
  assert.match((await answer(`many${run}`)).headers.get("cache-control"), /private, no-store/);
  const anonymous = await new SiteClient().json(`/api/notifications/artists?q=many${run}`);
  assert.equal(anonymous.status, 401);
});

test("only a complete subscription of a known push service is stored", async () => {
  const { client, user } = await verified("push-service");
  // The largest browser subscription that the endpoint limit allows.
  const endpoint = browser("x".repeat(2048 - browser("").length));
  const largest = await enroll(client, endpoint, { endpoint, expirationTime: null, keys });
  assert.equal(largest.status, 200);
  assert.equal((await enroll(client, browser(0), { junk: "x".repeat(5000) })).status, 400);
  const withoutKeys = { channel: "WEB_PUSH", endpoint: browser(0) };
  assert.equal((await client.json(subscriptionsPath, "PUT", withoutKeys)).status, 422);
  for (const other of [
    "http://fcm.googleapis.com/wp/0",
    "https://localhost/",
    "https://example.test/",
  ])
    assert.equal((await enroll(client, other)).status, 422, other);
  assert.deepEqual(await endpoints({ userId: user.id }), [endpoint]);
});

test("an account keeps its ten latest browsers", async () => {
  const { client, user } = await verified("ten-browsers");
  const stored = (channel) => endpoints({ userId: user.id, channel });
  // A Telegram chat connects through the bot, not through this route.
  const chat = { userId: user.id, channel: "TELEGRAM", endpoint: randomUUID() };
  await db.notificationSubscription.create({ data: { ...chat, confirmedAt: new Date() } });
  const name = (index) => browser(`${user.id}-${index}`);
  for (const index of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 1, 11])
    assert.equal((await enroll(client, name(index))).status, 200);
  assert.deepEqual(await stored("WEB_PUSH"), [3, 4, 5, 6, 7, 8, 9, 10, 1, 11].map(name));
  assert.deepEqual(await stored("TELEGRAM"), [chat.endpoint]);
  await Promise.all(Array.from({ length: 12 }, (_, index) => enroll(client, name(index))));
  assert.equal((await stored("WEB_PUSH")).length, 10);
});

test("an account gets one channel test a minute", async () => {
  const { client, user } = await verified("test-limit");
  const channelTest = (channel) => client.json("/api/notifications/status", "POST", { channel });
  assert.equal((await channelTest("TELEGRAM")).status, 503, "no bot is configured");
  const parallel = await Promise.all(Array.from({ length: 5 }, () => channelTest("EMAIL")));
  assert.deepEqual(parallel.map(({ status }) => status).sort(), [202, 429, 429, 429, 429]);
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
  const accounts = [await verified("first"), await verified("second")];
  for (let index = 0; index < 10; index += 1) {
    const endpoint = browser(randomUUID());
    const answers = await Promise.all(accounts.map(({ client }) => enroll(client, endpoint)));
    assert.deepEqual(
      answers.map(({ status }) => status),
      [200, 200],
    );
    assert.equal((await endpoints({ endpoint })).length, 1, endpoint);
  }
});

/** An account with a password and push in this browser, in another one and in a Telegram chat. */
async function accountWithBrowsers() {
  const email = address("browsers");
  const client = new SiteClient();
  await client.json("/api/auth/register", "POST", { email, password });
  const { id: userId } = await db.user.findUniqueOrThrow({ where: { email } });
  const [here, elsewhere] = [browser(`1-${userId}`), browser(`2-${userId}`)];
  const chat = { userId, channel: "TELEGRAM", endpoint: userId };
  await db.notificationSubscription.create({ data: { ...chat, confirmedAt: new Date() } });
  await enroll(client, here);
  await enroll(client, elsewhere);
  const stored = () => endpoints({ userId });
  return { client, email, userId, here, elsewhere, chat: userId, stored };
}

for (const [name, path, method, body] of [
  ["a sign-out everywhere", "/api/auth/sessions", "DELETE", {}],
  ["a new password", "/api/auth/password", "PUT", { password }],
])
  test(`${name} ends push in the other browsers`, async () => {
    const { client, here, chat, stored } = await accountWithBrowsers();
    const answer = await client.json(path, method, { ...body, pushEndpoint: here });
    assert.equal(answer.status, 204);
    assert.deepEqual(await stored(), [chat, here]);
  });

test("a sign-out ends push in this browser only, and never for another account", async () => {
  const { client, email, here, elsewhere, chat, stored } = await accountWithBrowsers();
  const neighbor = await verified("neighbor");
  const neighbors = browser(neighbor.user.id);
  await enroll(neighbor.client, neighbors);
  const signOut = async (pushEndpoint) => {
    assert.equal((await client.json("/api/auth/logout", "POST", { pushEndpoint })).status, 204);
    assert.equal((await client.json("/api/auth/me")).status, 401);
  };
  await signOut(neighbors);
  assert.deepEqual(await stored(), [chat, here, elsewhere]);
  await client.json("/api/auth/login", "POST", { email, password });
  await signOut(here);
  assert.deepEqual(await stored(), [chat, elsewhere]);
  assert.deepEqual(await endpoints({ userId: neighbor.user.id }), [neighbors]);
});

test("a sign-out everywhere from a browser without push ends push in all browsers", async () => {
  const { client, chat, stored } = await accountWithBrowsers();
  assert.equal((await client.json("/api/auth/sessions", "DELETE")).status, 204);
  assert.deepEqual(await stored(), [chat]);
});

test("a browser that asks for push while it is signed out gets none", async () => {
  const { client, email, userId, chat, stored } = await accountWithBrowsers();
  const other = new SiteClient();
  await other.json("/api/auth/login", "POST", { email, password });
  const waiting = async (tx, count) => {
    while ((await waitingLocks(tx)).length < count) await delay(5);
  };
  const requests = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const signOut = client.json("/api/auth/sessions", "DELETE");
    await waiting(tx, 1);
    // This browser is still signed in when it asks.
    const late = enroll(other, browser(randomUUID()));
    await waiting(tx, 2);
    return [signOut, late];
  });
  const answers = await Promise.all(requests);
  assert.deepEqual(
    answers.map(({ status }) => status),
    [204, 401],
  );
  assert.deepEqual(await stored(), [chat]);
});
