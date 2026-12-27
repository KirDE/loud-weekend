// test-suite: notifications:e2e
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { NotificationFrequency } from "@prisma/client";
import { db } from "../lib/db.ts";
import { publishReviewedLinkedAdmission } from "../lib/catalog/publication.ts";
import { drainIngestionNotificationOutbox } from "../lib/ingestion/notification-outbox.ts";
import { dispatchDue, recordChange } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const slug = `festival-alert-${randomUUID()}`;
const edition = `${slug}:2027`;
const originalFetch = globalThis.fetch;
const recipients: string[] = [];

const address = (name: string) => `${name}-${slug}@example.test`;
/** The settings page stores the bare festival slug, or null for all festivals. */
const follow = (name: string, ...scopes: [string | null, NotificationFrequency][]) =>
  db.user.create({
    data: {
      email: address(name),
      emailVerifiedAt: new Date(),
      notificationPreferences: {
        create: scopes.map(([festivalId, frequency]) => ({
          festivalId,
          frequency,
          eventType: "TICKETS_ON_SALE",
          channel: "EMAIL",
        })),
      },
    },
  });
const removeFollowers = () => db.user.deleteMany({ where: { email: { endsWith: address("") } } });

test.before(() => {
  process.env.EMAIL_WEBHOOK_URL = "https://provider.example.test/email";
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), process.env.EMAIL_WEBHOOK_URL);
    recipients.push(JSON.parse(String(init?.body)).to);
    return new Response("fixture receiver", { status: 202 });
  };
});

test.afterEach(removeFollowers);

test.after(async () => {
  globalThis.fetch = originalFetch;
  await db.notificationEvent.deleteMany({ where: { festivalId: edition } });
  // Publications are append-only; the whole disposable DB is removed by its owner.
  await db.$disconnect();
});

test("a published change reaches the followers of its festival once, by their closest scope", async () => {
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Followed fixture festival",
      officialUrl: "https://official.example.test/",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(0),
        },
      },
    },
    include: { editions: true },
  });
  await follow("festival", [slug, "IMMEDIATE"]);
  await follow("festival-and-all", [null, "IMMEDIATE"], [slug, "WEEKLY"]);
  await follow("edition-and-festival", [slug, "WEEKLY"], [edition, "DAILY"], [null, "IMMEDIATE"]);
  await follow("all", [null, "IMMEDIATE"]);
  await follow("other-festival", [`${slug}-two`, "IMMEDIATE"], [slug.slice(0, -1), "IMMEDIATE"]);
  await follow("other-edition", [`${slug}:2028`, "IMMEDIATE"]);

  const observedAt = new Date(Date.now() - 1000).toISOString();
  // Spread below, so that this compiles whether or not the reviewed input has a stock field.
  const stock = { observedStock: "available" as const };
  await db.$transaction((tx) =>
    publishReviewedLinkedAdmission(tx, {
      sourceId: randomUUID(),
      editionId: festival.editions[0].id,
      festivalSlug: slug,
      editionYear: 2027,
      changes: [
        {
          kind: "ticket_status_changed",
          field: "ticketStatus",
          before: "unknown",
          after: "available",
          reviewRequired: false,
          evidence: { url: "https://official.example.test/", observedAt, excerpt: "On sale" },
        },
      ],
      observedAt,
      ...stock,
      reviewedAt: new Date().toISOString(),
      evidence: {},
    }),
  );
  await drainIngestionNotificationOutbox(db);

  const deliveries = await db.notificationDelivery.findMany({
    where: { event: { festivalId: edition } },
    select: { frequency: true, user: { select: { email: true } } },
  });
  assert.deepEqual(
    Object.fromEntries(deliveries.map(({ user, frequency }) => [user.email, frequency])),
    {
      [address("festival")]: "IMMEDIATE",
      [address("festival-and-all")]: "WEEKLY",
      [address("edition-and-festival")]: "DAILY",
      [address("all")]: "IMMEDIATE",
    },
  );
  assert.equal(deliveries.length, 4);
});

test("a queued alert is sent only while a matching preference is still enabled", async () => {
  const names = ["kept", "deleted", "disabled", "re-enabled", "still-all"];
  for (const name of names) await follow(name, [slug, "WEEKLY"]);
  await db.notificationPreference.create({
    data: {
      user: { connect: { email: address("still-all") } },
      eventType: "TICKETS_ON_SALE",
      channel: "EMAIL",
    },
  });
  const event = await recordChange({
    dedupeKey: randomUUID(),
    festivalId: edition,
    type: "TICKETS_ON_SALE",
    title: "Fixture",
    message: "Fixture",
    occurredAt: new Date(),
  });
  const scope = (name: string) => ({ festivalId: slug, user: { email: address(name) } });
  await db.notificationPreference.deleteMany({
    where: { OR: [scope("deleted"), scope("still-all")] },
  });
  await db.notificationPreference.updateMany({
    where: { OR: [scope("disabled"), scope("re-enabled")] },
    data: { enabled: false },
  });
  await db.notificationPreference.updateMany({
    where: scope("re-enabled"),
    data: { enabled: true },
  });
  const queued = await db.notificationDelivery.updateMany({
    where: { eventId: event.id, status: "PENDING", frequency: "WEEKLY" },
    data: { nextAttemptAt: new Date(0) },
  });
  assert.equal(queued.count, names.length);

  await dispatchDue();

  assert.deepEqual(recipients.toSorted(), [address("kept"), address("still-all")]);
  const skipped = await db.notificationDelivery.findMany({
    where: { eventId: event.id, status: "SKIPPED" },
    select: { lastError: true, user: { select: { email: true } } },
    orderBy: { user: { email: "asc" } },
  });
  assert.deepEqual(
    skipped,
    ["deleted", "disabled", "re-enabled"].map((name) => ({
      lastError: "Festival alert is no longer enabled",
      user: { email: address(name) },
    })),
  );
});
