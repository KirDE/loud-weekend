// test-suite: notifications:e2e
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { NotificationFrequency } from "@prisma/client";
import { db } from "../lib/db.ts";
import { notificationEventsForChanges } from "../lib/ingestion/notification-events.ts";
import { dispatchDue, recordChange } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = `alert-digest-${randomUUID()}`;
const originalFetch = globalThis.fetch;
const messages: { key: string; to: string; subject: string; text: string }[] = [];
let providerStatus = 202;

/** One user who follows the lineup additions of all festivals. */
const follow = (name: string, frequency: NotificationFrequency) =>
  db.user.create({
    data: {
      email: `${name}-${prefix}@example.test`,
      emailVerifiedAt: new Date(),
      notificationPreferences: {
        create: { eventType: "ARTIST_ADDED", channel: "EMAIL", frequency },
      },
    },
  });

/** Records the changes of one publication, as the outbox does. */
async function publish(festival: string, artists: string[]) {
  const changes = artists.map((after) => ({
    kind: "artist_added" as const,
    field: "lineup",
    after,
    reviewRequired: false,
  }));
  const events = notificationEventsForChanges(
    { slug: `${prefix}-${festival}`, name: `Fixture ${festival}`, editionYear: 2027 },
    changes,
    new Date().toISOString(),
  );
  for (const event of events)
    await recordChange({ ...event, occurredAt: new Date(event.occurredAt) });
}
const link = (festival: string) => `https://loudweekend.eu/festivals/${prefix}-${festival}/2027/`;
const settings = "\n\nChange or stop alerts: https://loudweekend.eu/notifications/";

const deliveries = () =>
  db.notificationDelivery.findMany({ orderBy: { event: { createdAt: "asc" } } });
/** Brings the waiting deliveries forward to their time, then lets this many dispatchers run at once. */
async function dispatch(runs = 1) {
  messages.length = 0;
  await db.notificationDelivery.updateMany({
    where: { status: "PENDING" },
    data: { nextAttemptAt: new Date(0) },
  });
  return (await Promise.all(Array.from({ length: runs }, () => dispatchDue()))).flat();
}

test.before(() => {
  process.env.EMAIL_WEBHOOK_URL = "https://provider.example.test/email";
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), process.env.EMAIL_WEBHOOK_URL);
    const { deliveryId, ...body } = JSON.parse(String(init?.body));
    const key = new Headers(init?.headers).get("idempotency-key")!;
    assert.equal(deliveryId, key);
    messages.push({ key, ...body });
    return new Response("fixture receiver", { status: providerStatus });
  };
});

test.beforeEach(async () => {
  providerStatus = 202;
  // Followers and queued alerts of earlier suites would join these runs.
  await db.notificationDelivery.deleteMany();
  await db.notificationPreference.deleteMany();
});

test.afterEach(async () => {
  await db.user.deleteMany({ where: { email: { endsWith: `${prefix}@example.test` } } });
  await db.notificationEvent.deleteMany({ where: { festivalId: { startsWith: prefix } } });
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  await db.$disconnect();
});

test("40 daily changes become one message that names the festival and the artists", async () => {
  const { email } = await follow("daily", "DAILY");
  const artists = Array.from({ length: 40 }, (_, index) => `Band ${index + 1}`);
  await publish("one", artists);

  const results = await dispatch();
  assert.deepEqual(
    messages.map(({ to, subject, text }) => ({ to, subject, text })),
    [
      {
        to: email,
        subject: "Fixture one",
        text: `New artists (40): ${artists.join(", ")}\n${link("one")}${settings}`,
      },
    ],
  );
  // Operators still see each change, and which message carried it.
  assert.equal(results.length, 40);
  const states = (await deliveries()).map((item) => [item.status, item.attempts, item.messageId]);
  assert.deepEqual(states, Array(40).fill(["SENT", 1, messages[0].key]));
});

test("a retry repeats the message, and a change in between goes into the next one", async () => {
  const { id: userId } = await follow("weekly", "WEEKLY");
  await publish("one", ["Band 1", "Band 2"]);
  await publish("two", ["Band 1"]);
  providerStatus = 503;
  await dispatch();
  const [first] = messages;
  assert.equal(first.subject, "Loud Weekend: news from 2 festivals");
  assert.equal(
    first.text,
    `Fixture one\nNew artists (2): Band 1, Band 2\n${link("one")}\n\n` +
      `Fixture two\nNew artist: Band 1\n${link("two")}${settings}`,
  );

  // The provider knows the message by its key, so a new language counts only for the next message.
  await db.user.update({ where: { id: userId }, data: { language: "de" } });
  await publish("one", ["Late band"]);
  providerStatus = 202;
  await dispatch();
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], first);
  assert.equal(
    messages[1].text,
    `Neu im Line-up: Late band\n${link("one")}\n\n` +
      "Benachrichtigungen ändern oder beenden: https://loudweekend.eu/notifications/",
  );
  assert.notEqual(messages[1].key, first.key);
  await dispatch();
  assert.deepEqual(messages, []);
});

test("changes that are no longer followed are left out, and nothing is sent without any", async () => {
  const { id: userId } = await follow("partly", "DAILY");
  await publish("one", ["Band 1"]);
  await publish("two", ["Band 2", "Band 3"]);
  providerStatus = 503;
  await dispatch();
  const [{ key }] = messages;

  // From now on the user follows only the second festival.
  await db.notificationPreference.updateMany({
    where: { userId },
    data: { festivalId: `${prefix}-two` },
  });
  providerStatus = 202;
  await dispatch();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, `New artists (2): Band 2, Band 3\n${link("two")}${settings}`);
  assert.notEqual(messages[0].key, key, "another content must not reuse the key");
  const states = (await deliveries()).map(({ status }) => status);
  assert.deepEqual(states, ["SKIPPED", "SENT", "SENT"]);

  await publish("two", ["Band 4", "Band 5"]);
  await db.notificationPreference.deleteMany({ where: { userId } });
  assert.deepEqual(
    (await dispatch()).map(({ status }) => status),
    ["skipped", "skipped"],
  );
  assert.deepEqual(messages, []);
});

test("immediate alerts of one publication share a message, other festivals keep their own", async () => {
  await follow("immediate", "IMMEDIATE");
  await publish("one", ["Band 1", "Band 2"]);
  await publish("two", ["Band 1", "Band 2", "Band 3"]);
  await dispatch();
  assert.deepEqual(
    messages.map(({ subject, text }) => [subject, text.split(":")[0]]),
    [
      ["Fixture one", "New artists (2)"],
      ["Fixture two", "New artists (3)"],
    ],
  );
});

test("a message is in the language of the account", async () => {
  const { id } = await follow("german", "IMMEDIATE");
  await db.user.update({ where: { id }, data: { language: "de" } });
  await publish("one", ["Band 1"]);
  await dispatch();
  assert.equal(
    messages[0].text,
    `Neu im Line-up: Band 1\n${link("one")}\n\n` +
      "Benachrichtigungen ändern oder beenden: https://loudweekend.eu/notifications/",
  );
});

test("dispatchers that run at once neither repeat a change nor share out a message", async () => {
  const names = Array.from({ length: 8 }, (_, index) => `user-${index}`);
  for (const name of names) await follow(name, "DAILY");
  const artists = Array.from({ length: 30 }, (_, index) => `Band ${index + 1}`);
  await publish("one", artists);
  await dispatch(4);
  assert.equal(new Set(messages.map(({ to }) => to)).size, names.length);
  assert.equal(messages.length, names.length);
  for (const { text } of messages) assert.match(text, /^New artists \(30\): Band 1, .*, Band 30\n/);
});
