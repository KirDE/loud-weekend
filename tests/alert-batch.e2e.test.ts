// test-suite: notifications:e2e
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ArtistIdentityState } from "@prisma/client";
import {
  alertBatch,
  maxBatchBytes,
  saveAlertBatch,
  turnOffScopedAlerts,
} from "../lib/alert-batch.ts";
import { readBoundedJson } from "../lib/bounded-json.ts";
import { db } from "../lib/db.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = `alert-batch-${randomUUID()}`;
const festivalIds = Array.from({ length: 8 }, (_, index) => `${prefix}-festival-${index}`);
const eventTypes = [
  "ARTIST_ADDED",
  "FESTIVAL_DATE_MOVED",
  "TICKETS_ON_SALE",
  "TICKETS_SOLD_OUT",
  "TIMETABLE_PUBLISHED",
] as const;
const linked = [`${prefix}-linked-0`, `${prefix}-linked-1`];
const unresolved = `${prefix}-unresolved`;
const batch = (overrides = {}) =>
  alertBatch.parse({
    festivalIds,
    eventTypes,
    artistSlugs: linked,
    channel: "EMAIL",
    frequency: "DAILY",
    ...overrides,
  });
let userId = "";
let otherUserId = "";

/** Rows of a user as "scope event channel frequency enabled", without the random prefix. */
async function stored(id = userId) {
  const [preferences, watches] = await Promise.all([
    db.notificationPreference.findMany({ where: { userId: id } }),
    db.artistWatch.findMany({ where: { userId: id }, include: { artist: true } }),
  ]);
  return [
    ...preferences.map((row) => [row.festivalId ?? "all", row.eventType, row] as const),
    ...watches.map((row) => [row.artist.slug, "WATCH", row] as const),
  ]
    .map(([scope, event, { channel, frequency, enabled }]) =>
      [scope.replace(`${prefix}-`, ""), event, channel, frequency, enabled].join(" "),
    )
    .sort();
}

test.before(async () => {
  const artist = (slug: string, identityState: ArtistIdentityState) => ({
    slug,
    name: slug,
    aliases: [],
    genres: [],
    identityState,
    topTracks: [],
    recentSetlists: [],
    freshness: {},
  });
  await db.festival.createMany({
    data: festivalIds.map((slug) => ({
      slug,
      name: slug,
      officialUrl: "https://official.example.test/",
      country: "Germany",
      countryCode: "DE",
      genres: [],
    })),
  });
  await db.artist.createMany({
    data: [...linked.map((slug) => artist(slug, "LINKED")), artist(unresolved, "UNRESOLVED")],
  });
});

test.beforeEach(async () => {
  const user = (name: string) => db.user.create({ data: { email: `${name}@${prefix}.test` } });
  [{ id: userId }, { id: otherUserId }] = await Promise.all([user("one"), user("two")]);
});

test.afterEach(() => db.user.deleteMany({ where: { email: { endsWith: `@${prefix}.test` } } }));

test.after(async () => {
  await db.festival.deleteMany({ where: { slug: { startsWith: prefix } } });
  await db.artist.deleteMany({ where: { slug: { startsWith: prefix } } });
  await db.$disconnect();
});

test("one batch saves every festival, kind and artist, and repeating it adds nothing", async () => {
  await db.notificationPreference.createMany({
    data: [
      // Exists with another frequency and is turned off.
      { festivalId: festivalIds[0], frequency: "WEEKLY", enabled: false } as const,
      // Another channel and another scope are not part of the batch.
      { festivalId: festivalIds[0], channel: "TELEGRAM", frequency: "WEEKLY" } as const,
      { festivalId: null, frequency: "WEEKLY" } as const,
    ].map((row) => ({ channel: "EMAIL" as const, ...row, userId, eventType: "ARTIST_ADDED" })),
  });
  const untouched = ["all ARTIST_ADDED EMAIL WEEKLY true"];
  untouched.push("festival-0 ARTIST_ADDED TELEGRAM WEEKLY true");
  const expected = (frequency: string) =>
    [
      ...untouched,
      ...festivalIds.flatMap((_, index) =>
        eventTypes.map((event) => `festival-${index} ${event} EMAIL ${frequency} true`),
      ),
      ...linked.map((_, index) => `linked-${index} WATCH EMAIL ${frequency} true`),
    ].sort();

  assert.equal(await saveAlertBatch(userId, batch()), true);
  assert.deepEqual(await stored(), expected("DAILY"));

  assert.equal(await saveAlertBatch(userId, batch({ frequency: "IMMEDIATE" })), true);
  assert.deepEqual(await stored(), expected("IMMEDIATE"));

  const repeated = Array.from({ length: 4 }, () => saveAlertBatch(userId, batch()));
  assert.deepEqual(await Promise.all(repeated), [true, true, true, true]);
  assert.deepEqual(await stored(), expected("DAILY"));
  assert.deepEqual(await stored(otherUserId), []);
});

test("a batch with one entry that cannot get alerts saves nothing", async () => {
  for (const invalid of [
    { festivalIds: [...festivalIds, `${prefix}-missing`] },
    { artistSlugs: [...linked, unresolved] },
    { artistSlugs: [...linked, `${prefix}-missing`] },
  ]) {
    assert.equal(await saveAlertBatch(userId, batch(invalid)), false);
    assert.deepEqual(await stored(), []);
  }
});

test("a batch saves between 1 and 1000 alerts of known kinds", () => {
  const accepts = (overrides: object) =>
    alertBatch.safeParse({ ...batch(), festivalIds: [], artistSlugs: [], ...overrides }).success;
  const many = (count: number) => Array.from({ length: count }, (_, index) => `entry-${index}`);
  assert.equal(accepts({}), false);
  assert.equal(accepts({ festivalIds, eventTypes: [] }), false);
  assert.equal(accepts({ festivalIds: many(200) }), true);
  assert.equal(accepts({ festivalIds: many(200), artistSlugs: many(1) }), false);
  assert.equal(accepts({ artistSlugs: many(1000) }), true);
  assert.equal(accepts({ artistSlugs: many(1001) }), false);
  assert.equal(accepts({ festivalIds, eventTypes: ["UNKNOWN"] }), false);
  assert.equal(accepts({ festivalIds, channel: "FAX" }), false);
});

test("the size limit of a request fits the largest valid batch", async () => {
  const slugs = (first: string) =>
    Array.from({ length: 1000 }, (_, index) => `${first}${index}`.padEnd(200, "x"));
  const largest = JSON.stringify({
    festivalIds: slugs("a"),
    eventTypes: [],
    artistSlugs: slugs("b"),
    channel: "WEB_PUSH",
    frequency: "IMMEDIATE",
  });
  const read = (body: string) =>
    readBoundedJson(
      new Request("https://app.example.test/", { method: "POST", body }),
      maxBatchBytes,
    );
  assert.equal(alertBatch.safeParse((await read(largest)).value).success, true);
  assert.equal((await read(largest.padEnd(maxBatchBytes + 1))).tooLarge, true);
});

test("turning off covers every single festival and artist of this user only", async () => {
  await saveAlertBatch(otherUserId, batch());
  await saveAlertBatch(userId, batch());
  await saveAlertBatch(userId, batch({ channel: "WEB_PUSH" }));
  await db.notificationPreference.create({
    data: { userId, festivalId: null, eventType: "TICKETS_LOW", channel: "EMAIL" },
  });

  assert.equal(await turnOffScopedAlerts(userId), 84);
  const rows = await stored();
  assert.equal(rows.length, 85);
  assert.deepEqual(
    rows.filter((row) => row.endsWith("true")),
    ["all TICKETS_LOW EMAIL IMMEDIATE true"],
  );
  assert.equal((await stored(otherUserId)).filter((row) => row.endsWith("true")).length, 42);
});
