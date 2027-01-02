import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  NotificationChannel,
  NotificationEventType,
  NotificationFrequency,
  NotificationStatus,
} from "@prisma/client";
import { db } from "./support/db.ts";
import { notificationEventsForChanges } from "../lib/ingestion/notification-events.ts";
import { dispatchDue, recordChange } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);

async function clearRows() {
  await db.notificationDelivery.deleteMany();
  await db.notificationEvent.deleteMany();
  await db.notificationSubscription.deleteMany();
  await db.notificationPreference.deleteMany();
  const emails = ["staging-notifications@example.test", "erased-notifications@example.test"];
  await db.user.deleteMany({ where: { email: { in: emails } } });
}

const requests = [];
let beforeAcceptance;
const provider = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    requests.push({ idempotencyKey: request.headers["idempotency-key"], body: JSON.parse(body) });
    Promise.resolve()
      .then(() => beforeAcceptance?.())
      .then(() => response.writeHead(202).end("accepted"))
      .catch(() => response.writeHead(500).end("fixture failed"));
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const address = provider.address();
if (!address || typeof address === "string") throw new Error("Provider did not bind");
process.env.EMAIL_WEBHOOK_URL = `http://127.0.0.1:${address.port}/email`;

test("a mail is delivered once by two workers, and never to an erased account", async () => {
  try {
    await clearRows();
    const user = await db.user.create({
      data: {
        email: "staging-notifications@example.test",
        passwordHash: "not-used",
        emailVerifiedAt: new Date(),
      },
    });
    await db.notificationPreference.create({
      data: {
        userId: user.id,
        festivalId: "test-fest:2027",
        eventType: NotificationEventType.ARTIST_ADDED,
        channel: NotificationChannel.EMAIL,
        frequency: NotificationFrequency.IMMEDIATE,
      },
    });
    const [eventInput] = notificationEventsForChanges(
      {
        slug: "test-fest",
        name: "Test Fest",
        country: "DE",
        countryCode: "DE",
        officialUrl: "https://example.test",
        headliners: [],
        lineup: [],
        status: "confirmed",
        editionYear: 2027,
      },
      [{ kind: "artist_added", field: "lineup", after: "New Band", reviewRequired: false }],
      new Date().toISOString(),
    );
    await recordChange({ ...eventInput, occurredAt: new Date(eventInput.occurredAt) });
    await recordChange({ ...eventInput, occurredAt: new Date(eventInput.occurredAt) });

    assert.equal(
      await db.notificationEvent.count({ where: { dedupeKey: eventInput.dedupeKey } }),
      1,
      "detected change must persist once",
    );
    assert.equal(
      await db.notificationDelivery.count({
        where: { event: { dedupeKey: eventInput.dedupeKey } },
      }),
      1,
      "deduplicated event must create one delivery",
    );
    await Promise.all([dispatchDue(undefined, 100), dispatchDue(undefined, 100)]);
    assert.equal(requests.length, 1, "overlapping dispatchers must issue one provider request");
    const delivery = await db.notificationDelivery.findFirstOrThrow({
      where: { event: { dedupeKey: eventInput.dedupeKey } },
    });
    assert.equal(delivery.status, NotificationStatus.SENT);
    assert.equal(requests[0].idempotencyKey, delivery.id);
    assert.equal(requests[0].body.deliveryId, delivery.id);
    assert.equal(
      requests[0].body.text,
      "New artist: New Band\nhttps://loudweekend.eu/festivals/test-fest/2027/\n\n" +
        "Change or stop alerts: https://loudweekend.eu/notifications/",
    );
    const erased = await db.user.create({
      data: {
        email: "erased-notifications@example.test",
        emailVerifiedAt: new Date(),
        notificationPreferences: {
          create: {
            eventType: NotificationEventType.ARTIST_ADDED,
            channel: NotificationChannel.EMAIL,
          },
        },
      },
    });
    const queued = await db.notificationEvent.create({
      data: {
        dedupeKey: "erasure-dispatch-fixture",
        festivalId: "test-fest:2027",
        type: NotificationEventType.ARTIST_ADDED,
        title: "Test event",
        message: "Synthetic only",
        occurredAt: new Date(),
      },
    });
    await db.notificationDelivery.createMany({
      data: [user.id, erased.id].map((userId, index) => ({
        userId,
        eventId: queued.id,
        channel: NotificationChannel.EMAIL,
        frequency: NotificationFrequency.IMMEDIATE,
        nextAttemptAt: new Date(),
        createdAt: new Date(Date.now() - 10_000 + index * 1000),
      })),
    });
    beforeAcceptance = async () => {
      beforeAcceptance = undefined;
      await db.user.delete({ where: { id: erased.id } });
    };
    const sentBefore = requests.length;
    const dispatch = await dispatchDue();
    assert.equal(dispatch.length, 1, "a deleted account must not be sent to from a loaded batch");
    assert.equal(dispatch[0].status, "sent");
    assert.equal(
      requests.length,
      sentBefore + 1,
      "the deleted recipient must not reach the provider",
    );
    assert.equal(await db.notificationDelivery.count({ where: { userId: erased.id } }), 0);
  } finally {
    await clearRows();
    await db.$disconnect();
    await new Promise((resolve, reject) =>
      provider.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
