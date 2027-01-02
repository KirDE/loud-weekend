import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { db } from "./support/db.ts";
import { dispatchDue, recordChange } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = "provider-failure-fixture-";
const fixtures = { festivalId: { startsWith: prefix } };
const originalTimeout = AbortSignal.timeout;
let answer: { status: number; retryAfter?: string } | undefined;
let requests = 0;
const provider = createServer((_request, response) => {
  requests++;
  // Without an answer the relay accepts the connection and stays silent.
  if (answer)
    response
      .writeHead(answer.status, answer.retryAfter ? { "retry-after": answer.retryAfter } : {})
      .end();
});

const alerts = () =>
  db.notificationDelivery.findMany({
    where: { event: fixtures },
    orderBy: { createdAt: "asc" },
  });
/** One change at each of this many festivals, so that each alert is a message of its own. */
async function queue(count: number) {
  await db.notificationEvent.deleteMany({ where: fixtures });
  for (let index = 0; index < count; index++)
    await recordChange({
      dedupeKey: `${prefix}${index}`,
      festivalId: `${prefix}${index}:2027`,
      type: "ARTIST_ADDED",
      title: "Fixture festival",
      message: `artist added: Fixture ${index}`,
      occurredAt: new Date(),
    });
  requests = 0;
}
async function dispatch(limit?: number) {
  await db.notificationDelivery.updateMany({
    where: { status: "PENDING", event: fixtures },
    data: { nextAttemptAt: new Date(0) },
  });
  return (await dispatchDue(undefined, limit)).map((result) => result.status);
}

test.before(async () => {
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  // Followers and queued alerts of earlier suites would join these runs.
  await db.notificationDelivery.deleteMany();
  await db.notificationPreference.deleteMany();
  await db.user.create({
    data: {
      email: "provider-failure@example.test",
      emailVerifiedAt: new Date(),
      notificationPreferences: { create: { eventType: "ARTIST_ADDED", channel: "EMAIL" } },
    },
  });
});

test.beforeEach(() => {
  process.env.EMAIL_WEBHOOK_URL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/`;
});

test.after(async () => {
  await db.user.deleteMany({ where: { email: "provider-failure@example.test" } });
  await db.notificationEvent.deleteMany({ where: fixtures });
  await db.$disconnect();
  provider.closeAllConnections();
  provider.close();
});

test("an alert survives an outage of many hours and is sent after the recovery", async () => {
  await queue(1);
  answer = { status: 503 };
  let waited = 0;
  while (waited < 23 * 3_600_000) {
    const before = Date.now();
    assert.deepEqual(await dispatch(), ["retry"], `after ${waited / 60_000} minutes`);
    waited += (await alerts())[0].nextAttemptAt!.getTime() - before;
  }
  answer = { status: 202 };
  assert.deepEqual(await dispatch(), ["sent"]);
  assert.equal((await alerts())[0].lastError, null);
});

test("an endless outage and a refused request both end in a visible failure", async () => {
  for (const [status, attempts] of [
    [500, 29],
    [400, 5],
  ]) {
    await queue(1);
    answer = { status };
    for (let attempt = 1; attempt < attempts; attempt++)
      assert.deepEqual(await dispatch(), ["retry"], `${status}: attempt ${attempt}`);
    assert.deepEqual(await dispatch(), ["failed"]);
    const [alert] = await alerts();
    assert.equal(alert.status, "FAILED");
    assert.equal(alert.attempts, attempts);
    assert.equal(alert.lastError, `Provider returned ${status}`);
  }
});

/** Lets a pause pass at once: the clock jumps, and the list holds how long each pause was. */
function skipPauses(t: TestContext) {
  const clock = Date.now;
  let elapsed = 0;
  const pauses: number[] = [];
  t.mock.method(Date, "now", () => clock() + elapsed);
  const sleep = t.mock.method(timers, "setTimeout", async (ms: number) => {
    pauses.push(ms);
    elapsed += ms;
  });
  // The dispatcher imports the function by its name.
  syncBuiltinESMExports();
  t.after(() => {
    sleep.mock.restore();
    syncBuiltinESMExports();
  });
  return pauses;
}

const isPauseOfOneSecond = ([ms, ...others]: number[]) =>
  others.length === 0 && ms > 500 && ms <= 1000;

test("a short Retry-After delays the rest of the batch within the same run", async (t) => {
  await queue(3);
  const pauses = skipPauses(t);
  answer = { status: 429, retryAfter: "1" };
  // This listener runs after the provider has answered the first request.
  provider.once("request", () => {
    answer = { status: 202 };
  });
  assert.deepEqual(await dispatch(), ["retry", "sent", "sent"]);
  assert.ok(isPauseOfOneSecond(pauses), `${pauses}`);
  assert.equal(requests, 3);
});

test("a long Retry-After ends the run without a counted attempt for the rest", async () => {
  await queue(3);
  answer = { status: 429, retryAfter: "7200" };
  const before = Date.now();
  assert.deepEqual(await dispatch(), ["retry"]);
  assert.equal(requests, 1);
  const waiting = await alerts();
  assert.deepEqual(
    waiting.map((alert) => [alert.status, alert.attempts, alert.lastError, alert.claimToken]),
    [
      ["PENDING", 1, "Provider returned 429", null],
      ["PENDING", 0, null, null],
      ["PENDING", 0, null, null],
    ],
  );
  for (const alert of waiting) assert.ok(alert.nextAttemptAt!.getTime() >= before + 7_200_000);
});

test("a silent provider cannot hold a run or another channel", { timeout: 20_000 }, async (t) => {
  const clock = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => clock() + elapsed);
  t.mock.method(AbortSignal, "timeout", (delay: number) => {
    elapsed += delay;
    return originalTimeout.call(AbortSignal, 5);
  });
  process.env.AUTH_SECRET = "fixture secret with at least 32 characters";
  const endpoint = "https://fcm.googleapis.com/wp/fixture";
  const p256dh = createECDH("prime256v1").generateKeys("base64url");
  const metadata = { keys: { p256dh, auth: "a".repeat(22) } };
  const request = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) =>
    url === endpoint ? new Response() : request(url, init),
  );
  await queue(25);
  const { id: userId } = await db.user.update({
    where: { email: "provider-failure@example.test" },
    data: {
      notificationSubscriptions: { create: { channel: "WEB_PUSH", endpoint, metadata } },
      notificationPreferences: {
        create: { eventType: "ARTIST_ADDED", channel: "WEB_PUSH", activatedAt: new Date(0) },
      },
    },
  });
  const { eventId } = (await alerts())[0];
  await db.notificationDelivery.create({
    data: { userId, eventId, channel: "WEB_PUSH", frequency: "IMMEDIATE" },
  });
  answer = undefined;
  // The older emails alone fill a batch of 25 and need more time than one run has.
  const results = await dispatch(25);
  await db.notificationPreference.deleteMany({ where: { userId, channel: "WEB_PUSH" } });
  assert.ok(elapsed >= 180_000 && elapsed <= 220_000, `${elapsed} ms`);
  const waiting = await alerts();
  const push = waiting.pop()!;
  assert.deepEqual([push.channel, push.status], ["WEB_PUSH", "SENT"]);
  const retried = results.filter((status) => status === "retry").length;
  assert.ok(retried < 25 && results.length === retried + 1);
  assert.equal(waiting[0].lastError, "Provider request failed");
  assert.deepEqual(
    waiting.map((alert) => [alert.status, alert.attempts, alert.claimToken]),
    waiting.map((_, index) => ["PENDING", index < retried ? 1 : 0, null]),
  );
});

test("a message for two browsers waits for the service that asks for the longest time", async (t) => {
  await queue(1);
  process.env.AUTH_SECRET = "fixture secret with at least 32 characters";
  const p256dh = createECDH("prime256v1").generateKeys("base64url");
  const metadata = { keys: { p256dh, auth: "a".repeat(22) } };
  const [failing, limited] = ["failing", "limited"].map(
    (name) => `https://fcm.googleapis.com/wp/${name}`,
  );
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === failing) return new Response(null, { status: 503 });
    // The other failure is known first.
    await new Promise((resolve) => setTimeout(resolve, 100));
    return new Response(null, { status: 429, headers: { "retry-after": "3600" } });
  });
  const { id: userId } = await db.user.update({
    where: { email: "provider-failure@example.test" },
    data: {
      notificationSubscriptions: {
        deleteMany: {},
        create: [failing, limited].map((endpoint) => ({
          channel: "WEB_PUSH" as const,
          endpoint,
          metadata,
        })),
      },
      notificationPreferences: {
        create: { eventType: "ARTIST_ADDED", channel: "WEB_PUSH", activatedAt: new Date(0) },
      },
    },
  });
  const [{ id, eventId }] = await alerts();
  await db.notificationDelivery.delete({ where: { id } });
  await db.notificationDelivery.create({
    data: { userId, eventId, channel: "WEB_PUSH", frequency: "IMMEDIATE" },
  });
  const before = Date.now();
  assert.deepEqual(await dispatch(), ["retry"]);
  const [waiting] = await alerts();
  await db.notificationSubscription.deleteMany({ where: { userId } });
  await db.notificationPreference.deleteMany({ where: { userId, channel: "WEB_PUSH" } });
  assert.equal(waiting.status, "PENDING");
  assert.ok(waiting.nextAttemptAt!.getTime() >= before + 3_600_000);
});

const mozilla = "https://updates.push.services.mozilla.com/wpush/";
const google = "https://fcm.googleapis.com/wp/";
const asksToWait = (status: number, seconds: string) =>
  new Response(null, { status, headers: { "retry-after": seconds } });
/** One browser push message for each account, in this order. Its browsers use these services. */
async function queuePushes(t: TestContext, accounts: Record<string, string[]>) {
  await queue(1);
  process.env.AUTH_SECRET = "fixture secret with at least 32 characters";
  const p256dh = createECDH("prime256v1").generateKeys("base64url");
  const metadata = { keys: { p256dh, auth: "a".repeat(22) } };
  const removeUsers = () => db.user.deleteMany({ where: { email: { startsWith: prefix } } });
  await removeUsers();
  t.after(removeUsers);
  const [{ id, eventId }] = await alerts();
  await db.notificationDelivery.delete({ where: { id } });
  for (const [index, [name, services]] of Object.entries(accounts).entries())
    await db.user.create({
      data: {
        email: `${prefix}${name}@example.test`,
        notificationPreferences: {
          create: { eventType: "ARTIST_ADDED", channel: "WEB_PUSH", activatedAt: new Date(0) },
        },
        notificationSubscriptions: {
          create: services.map((service) => ({
            channel: "WEB_PUSH",
            endpoint: service + name,
            metadata,
          })),
        },
        notificationDeliveries: {
          create: {
            eventId,
            channel: "WEB_PUSH",
            frequency: "IMMEDIATE",
            createdAt: new Date(index),
          },
        },
      },
    });
}

test("a push service that asks for a pause does not hold up the browsers of the others", async (t) => {
  await queuePushes(t, {
    first: [mozilla],
    other: [google],
    second: [mozilla],
    both: [mozilla, google],
  });
  // The last answer of Mozilla stays.
  let answers = [asksToWait(503, "7200")];
  let asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);
    if (url.startsWith(google)) return new Response();
    return answers.length > 1 ? answers.shift() : answers[0];
  });

  const before = Date.now();
  assert.deepEqual(await dispatch(), ["retry", "sent", "retry"]);
  assert.deepEqual(asked, [`${mozilla}first`, `${google}other`, `${google}both`]);
  const states = await alerts();
  assert.deepEqual(
    states.map((alert) => [alert.status, alert.attempts, alert.deliveredTo.length]),
    [
      ["PENDING", 1, 0],
      ["SENT", 1, 1],
      ["PENDING", 0, 0],
      ["PENDING", 1, 1],
    ],
  );
  for (const { status, nextAttemptAt } of states)
    assert.ok(status === "SENT" || nextAttemptAt!.getTime() >= before + 7_200_000);

  // The run waits for a short pause, and the browser that has the message is not asked again.
  const pauses = skipPauses(t);
  answers = [asksToWait(429, "1"), new Response()];
  asked = [];
  assert.deepEqual(await dispatch(), ["retry", "sent", "sent"]);
  assert.deepEqual(asked, [`${mozilla}first`, `${mozilla}second`, `${mozilla}both`]);
  assert.ok(isPauseOfOneSecond(pauses), `${pauses}`);
});

test("a push service gets its pause also from messages that the run no longer reaches", async (t) => {
  await queuePushes(t, {
    first: [mozilla],
    slow: [google],
    second: [mozilla],
    both: [google, mozilla],
    last: [google],
  });
  const clock = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => clock() + elapsed);
  let asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);
    if (url.startsWith(mozilla)) return asksToWait(503, "7200");
    // This answer takes the rest of the run.
    elapsed += 200_000;
    return new Response();
  });
  const before = Date.now();
  assert.deepEqual(await dispatch(), ["retry", "sent"]);
  assert.deepEqual(asked, [`${mozilla}first`, `${google}slow`]);
  const waiting = (await alerts()).slice(2, 4);
  for (const { status, attempts, claimToken, nextAttemptAt } of waiting) {
    assert.deepEqual([status, attempts, claimToken], ["PENDING", 0, null]);
    assert.ok(nextAttemptAt!.getTime() >= before + 7_200_000);
  }

  asked = [];
  assert.deepEqual(
    (await dispatchDue()).map(({ status }) => status),
    ["sent"],
  );
  assert.deepEqual(asked, [`${google}last`]);
});

test("a wrong provider URL is not repeated in the stored error", async () => {
  for (const [url, error] of [
    ["http://relay:hidden-value@127.0.0.1/email", "Email provider is not configured"],
    ["relay.example.test/hook?key=hidden-value", "Email provider is not configured"],
    ["http://127.0.0.1:1/hook?key=hidden-value", "Provider request failed"],
  ]) {
    process.env.EMAIL_WEBHOOK_URL = url;
    await queue(1);
    assert.deepEqual(await dispatch(), ["retry"]);
    assert.equal((await alerts())[0].lastError, error);
  }
});
