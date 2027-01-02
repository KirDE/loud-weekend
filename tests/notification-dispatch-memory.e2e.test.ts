import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
// @ts-expect-error The library that web-push encrypts with has no types.
import ece from "http_ece";
import { db } from "../lib/db.ts";
import { dispatchDue, maxSubscriptions } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.AUTH_SECRET = "fixture secret with at least 32 characters";
const fixture = `dispatch-memory-${randomUUID()}`;
const email = `${fixture}@example.test`;
let userId: string;

/** One change at each of this many festivals, so that each alert is a message of its own. */
async function queue(count: number) {
  const keys = Array.from({ length: count }, (_, index) => `user-test:${userId}:${index}`);
  await db.notificationEvent.createMany({
    data: keys.map((key) => ({
      id: key,
      dedupeKey: key,
      festivalId: `${fixture}-${key}`,
      type: "TIMETABLE_PUBLISHED",
      title: "Fixture",
      message: "Synthetic only",
      occurredAt: new Date(),
    })),
  });
  await db.notificationDelivery.createMany({
    data: keys.map((eventId) => ({
      eventId,
      userId,
      channel: "WEB_PUSH",
      frequency: "IMMEDIATE",
      nextAttemptAt: new Date(0),
    })),
  });
}
const deliveries = () => db.notificationDelivery.findMany({ where: { userId } });

test.beforeEach(async () => {
  // Alerts that an earlier suite left due would join these runs.
  await db.notificationDelivery.deleteMany();
  userId = (await db.user.create({ data: { email } })).id;
});

test.afterEach(async () => {
  await db.user.deleteMany({ where: { email } });
  await db.notificationEvent.deleteMany({ where: { festivalId: { startsWith: fixture } } });
});

test.after(() => db.$disconnect());

test("the stored subscriptions of a user are read per message, never per alert", async (t) => {
  await db.notificationSubscription.createMany({
    data: Array.from({ length: 30 }, (_, index) => ({
      userId,
      channel: "WEB_PUSH",
      endpoint: `https://push.example.test/${index}`,
      metadata: { fixture: "synthetic" },
    })),
  });
  await queue(5);
  // Without a secret there is no provider, so every message only counts its attempt.
  const secret = process.env.AUTH_SECRET;
  process.env.AUTH_SECRET = "";
  const { findMany } = db.notificationSubscription;
  const limits: (number | undefined)[] = [];
  const recording = (query: { take?: number }) => {
    limits.push(query.take);
    return findMany(query);
  };
  Object.assign(db.notificationSubscription, { findMany: recording });
  const readDeliveries = db.notificationDelivery.findMany;
  const queries: unknown[] = [];
  Object.assign(db.notificationDelivery, {
    findMany: (query: object) => {
      queries.push(query);
      return readDeliveries(query);
    },
  });
  t.after(() => {
    process.env.AUTH_SECRET = secret;
    Object.assign(db.notificationSubscription, { findMany });
    Object.assign(db.notificationDelivery, { findMany: readDeliveries });
  });
  assert.equal((await dispatchDue(undefined, 500)).length, 5);
  // One copy of all rows for each alert once filled the memory of the server.
  assert.deepEqual(limits, Array(5).fill(maxSubscriptions));
  assert.equal(queries.length, 5);
  assert.doesNotMatch(JSON.stringify(queries), /subscription/i);
  const states = new Set((await deliveries()).map((item) => `${item.status} ${item.attempts}`));
  assert.deepEqual([...states], ["PENDING 1"]);
});

/** A browser subscription with its private half, which stays in the browser. */
function browser(host: string) {
  const pair = createECDH("prime256v1");
  const p256dh = pair.generateKeys("base64url");
  const auth = randomBytes(16).toString("base64url");
  return { pair, endpoint: `https://${host}/${randomUUID()}`, keys: { p256dh, auth } };
}

test("every enabled browser gets the message once, also when one of them needs a retry", async (t) => {
  const phone = browser("fcm.googleapis.com");
  const laptop = browser("updates.push.services.mozilla.com");
  const ended = browser("web.push.apple.com");
  const disabled = browser("fcm.googleapis.com");
  const internal = browser("127.0.0.1");
  for (const { endpoint, keys } of [phone, laptop, ended, disabled, internal])
    await db.notificationSubscription.create({
      data: {
        userId,
        channel: "WEB_PUSH",
        endpoint,
        metadata: { endpoint, keys },
        enabled: endpoint !== disabled.endpoint,
      },
    });
  await db.notificationSubscription.create({
    data: { userId, channel: "TELEGRAM", endpoint: "chat", confirmedAt: new Date() },
  });
  await queue(1);

  let laptopStatus = 503;
  const requests = new Map<string, RequestInit>();
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.set(url, init);
    if (url === ended.endpoint) return new Response(null, { status: 410 });
    return new Response(null, { status: url === laptop.endpoint ? laptopStatus : 201 });
  });
  await dispatchDue();
  assert.deepEqual(
    [...requests.keys()].sort(),
    [phone, laptop, ended].map(({ endpoint }) => endpoint).sort(),
  );
  const [waiting] = await deliveries();
  assert.deepEqual([waiting.status, waiting.attempts], ["PENDING", 1]);
  const left = await db.notificationSubscription.findMany({
    where: { userId, channel: "WEB_PUSH" },
    select: { endpoint: true },
  });
  // The ended one and the address that is no push service are gone.
  assert.deepEqual(
    left.map(({ endpoint }) => endpoint).sort(),
    [phone, laptop, disabled].map(({ endpoint }) => endpoint).sort(),
  );

  const { headers, body, redirect } = requests.get(phone.endpoint)!;
  assert.equal(redirect, "manual");
  assert.match((headers as Record<string, string>).Authorization, /^vapid t=[^,]+, k=[\w-]{87}$/);
  const message = ece
    .decrypt(Buffer.from(body as Uint8Array), {
      version: "aes128gcm",
      privateKey: phone.pair,
      authSecret: phone.keys.auth,
    })
    .toString();
  assert.deepEqual(JSON.parse(message), {
    id: waiting.id,
    title: "Fixture",
    body: "Synthetic only",
    settings: { label: "Change or stop alerts", url: "https://loudweekend.eu/notifications/" },
  });

  requests.clear();
  laptopStatus = 201;
  await db.notificationDelivery.updateMany({
    where: { userId },
    data: { nextAttemptAt: new Date(0) },
  });
  await dispatchDue();
  assert.deepEqual([...requests.keys()], [laptop.endpoint]);
  const [sent] = await deliveries();
  assert.deepEqual([sent.status, sent.deliveredTo.length, sent.lastError], ["SENT", 2, null]);
});

test("a message without a remaining browser is left out", async (t) => {
  const { endpoint, keys } = browser("fcm.googleapis.com");
  await db.notificationSubscription.create({
    data: { userId, channel: "WEB_PUSH", endpoint, metadata: { endpoint, keys } },
  });
  await queue(1);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  await dispatchDue();
  const [delivery] = await deliveries();
  assert.deepEqual(
    [delivery.status, delivery.lastError],
    ["SKIPPED", "No active channel subscription"],
  );
});
