import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { database } from "../lib/database.ts";
import { databaseOf } from "./support/prisma-client.mjs";
import { db } from "./support/db.ts";
import { within } from "./support/transaction-bridge.ts";
import { publishAdminFestivalChange } from "../lib/catalog/publication.ts";
import { recordArtistLineupAdditions } from "../lib/catalog/artist-notifications.ts";
import { dispatchDue, recordChange } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = `artist-watch-${randomUUID()}`;
const calls: unknown[] = [];
const originalFetch = globalThis.fetch;
let providerStatus = 202;
let editionId: string;
let artistId: string;
let otherId: string;
let userId: string;
const slug = `${prefix}-festival`;
const now = new Date();
const prefs = (id: string, frequency: "IMMEDIATE" | "DAILY" | "WEEKLY" = "IMMEDIATE") => ({
  userId,
  artistId: id,

  channel: "EMAIL" as const,
  frequency,
});
const artist = (slug: string, name: string, aliases: string[] = []) => ({
  slug,
  name,
  aliases,
  genres: [],
  identityState: "LINKED" as const,
  topTracks: [],
  recentSetlists: [],
  freshness: {},
});

/** Reviewed roster replacement; a promoted act leaves the lineup before it becomes a headliner. */
async function publish(
  headliners: string[],
  lineup: string[],
  sourceId: string = randomUUID(),
  afterwards = () => {},
) {
  return db.$transaction(async (tx) => {
    const publications = [];
    for (const [field, afterValue] of Object.entries({ lineup, headliners })) {
      const billing = field === "lineup" ? "LINEUP" : "HEADLINER";
      const before = await tx.lineupEntry.findMany({
        where: { editionId, billing, status: "ANNOUNCED" },
        include: { artist: true },
        orderBy: { position: "asc" },
      });
      const beforeValue = before.map((entry) => entry.artist.name);
      if (isDeepStrictEqual(beforeValue, afterValue)) continue;
      const id = `${sourceId}-${field}`;
      publications.push(
        await publishAdminFestivalChange(await within(tx), {
          actorLabel: "fixture-editor",
          change: {
            id,
            resourceKey: slug,
            field,
            beforeValue,
            afterValue,
            parserRunId: null,
            sourceEvidence: { url: "https://official.example.test/lineup" },
          },
        }),
      );
    }
    afterwards();
    return publications.at(-1);
  });
}

async function stagedCutoff(at: Date) {
  const publication = await db.catalogPublication.findFirstOrThrow({
    where: { festivalSlug: slug },
  });
  const row = await db.ingestionNotificationOutbox.create({
    data: {
      publicationId: publication.id,
      dedupeKey: randomUUID(),
      event: {},
      createdAt: at,
      deliveredAt: at,
    },
  });
  return { outboxId: row.id };
}

test.before(async () => {
  const one = await db.artist.create({
    data: artist(`${prefix}-one`, `Watch Artist ${prefix}`, [`Verified Watch Alias ${prefix}`]),
  });
  const two = await db.artist.create({ data: artist(`${prefix}-two`, `Other Artist ${prefix}`) });
  artistId = one.id;
  otherId = two.id;
  const user = await db.user.create({
    data: { email: `${prefix}@example.test`, emailVerifiedAt: now },
  });
  userId = user.id;
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Unsaved fixture festival",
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
          sourceUpdatedAt: now,
        },
      },
    },
    include: { editions: true },
  });
  editionId = festival.editions[0].id;
  process.env.EMAIL_WEBHOOK_URL = "https://provider.example.test/email";
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), process.env.EMAIL_WEBHOOK_URL);
    calls.push(JSON.parse(String(init?.body)));
    return new Response("fixture receiver", { status: providerStatus });
  };
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  await db.user.deleteMany({ where: { id: userId } });
  await db.notificationEvent.deleteMany({ where: { festivalId: `${slug}:2027` } });
  // Publications are append-only; the whole disposable DB is removed by its owner.
  await db.$disconnect();
});

test("canonical watch reaches an unsaved festival once; alias, promotion and replay are no-ops", async () => {
  await db.artistWatch.create({ data: prefs(artistId) });
  const sourceId = randomUUID();
  const result = await publish([], [`Verified Watch Alias ${prefix}`], sourceId);
  assert.ok(result);
  const event = await db.notificationEvent.findFirstOrThrow({
    where: { artistId, festivalId: `${slug}:2027` },
  });
  assert.equal((event.payload as { publicationId: string }).publicationId, result.id);
  assert.equal(event.url, `https://loudweekend.eu/festivals/${slug}/2027/`);
  assert.equal(await db.notificationDelivery.count({ where: { eventId: event.id, userId } }), 1);
  assert.equal(await db.syncDocument.count({ where: { userId } }), 0);
  await publish([], [`Verified Watch Alias ${prefix}`], sourceId);
  await publish([`Watch Artist ${prefix}`], []);
  await recordChange({
    dedupeKey: event.dedupeKey,
    festivalId: event.festivalId,
    artistId,
    type: event.type,
    title: "Should not replace",
    message: "Should not replay",
    occurredAt: now,
  });
  await Promise.all([dispatchDue(), dispatchDue()]);
  assert.equal(calls.length, 1);
  assert.equal(
    await db.notificationEvent.count({ where: { artistId, festivalId: event.festivalId } }),
    1,
  );
  assert.equal(await db.notificationDelivery.count({ where: { eventId: event.id } }), 1);
});

test("removal, unchanged billing and unrelated IDs never alert; publication rollback is atomic", async () => {
  await publish([`Watch Artist ${prefix}`], [`Other Artist ${prefix}`]);
  assert.equal(await db.notificationDelivery.count({ where: { userId } }), 1);
  await publish([], [`Other Artist ${prefix}`]);
  assert.equal(await db.notificationDelivery.count({ where: { userId } }), 1);
  const added = await db.artist.create({
    data: artist(`${prefix}-rollback`, `Rollback Artist ${prefix}`),
  });
  await db.artistWatch.create({ data: prefs(added.id) });
  await assert.rejects(
    publish([], [`Other Artist ${prefix}`, `Rollback Artist ${prefix}`], undefined, () => {
      throw new Error("injected-rollback");
    }),
    /injected-rollback/,
  );
  assert.equal(await db.notificationEvent.count({ where: { artistId: added.id } }), 0);
  assert.equal(await db.lineupEntry.count({ where: { artistId: added.id, editionId } }), 0);
});

test("homonymous IDs are not guessed and unlinked, cancelled and archived entries stay quiet", async () => {
  const homonym = await db.artist.create({
    data: artist(`${prefix}-homonym`, `Watch Artist ${prefix}`),
  });
  await assert.rejects(publish([], [`Watch Artist ${prefix}`]), /Ambiguous artist identity/);
  assert.equal(await db.notificationEvent.count({ where: { artistId: homonym.id } }), 0);
  const unresolved = await db.artist.create({
    data: {
      ...artist(`${prefix}-unknown`, `Unknown Artist ${prefix}`),
      identityState: "UNRESOLVED",
    },
  });
  await publish([], [`Other Artist ${prefix}`, `Unknown Artist ${prefix}`]);
  assert.equal(await db.notificationEvent.count({ where: { artistId: unresolved.id } }), 0);
  await db.festivalEdition.update({ where: { id: editionId }, data: { recordState: "ARCHIVED" } });
  await database.transaction((tx) => recordArtistLineupAdditions(tx, editionId, [], randomUUID()));
  assert.equal(await db.notificationEvent.count({ where: { artistId: otherId } }), 1);
  await db.festivalEdition.update({ where: { id: editionId }, data: { recordState: "CURRENT" } });
  await db.lineupEntry.update({
    where: { editionId_artistId: { editionId, artistId: otherId } },
    data: { status: "CANCELLED" },
  });
  const count = await db.notificationEvent.count({ where: { artistId: otherId } });
  await database.transaction((tx) => recordArtistLineupAdditions(tx, editionId, [], randomUUID()));
  assert.equal(await db.notificationEvent.count({ where: { artistId: otherId } }), count);
});

test("an artist of a TBA edition alerts only when the edition has a date", async (t) => {
  const { id } = await db.artist.create({
    data: {
      ...artist(`${prefix}-first`, `First Artist ${prefix}`),
      appearances: { create: { editionId, billing: "LINEUP", position: 99 } },
    },
  });
  const setEdition = (data: { status: "TBA" | "CONFIRMED"; startDate: Date | null }) =>
    db.festivalEdition.update({ where: { id: editionId }, data });
  t.after(async () => {
    await setEdition({ status: "CONFIRMED", startDate: null });
    await db.lineupEntry.deleteMany({ where: { artistId: id } });
  });
  const alerts = async () => {
    await database.transaction((tx) =>
      recordArtistLineupAdditions(tx, editionId, [], randomUUID()),
    );
    return db.notificationEvent.count({ where: { artistId: id } });
  };
  await setEdition({ status: "TBA", startDate: null });
  assert.equal(await alerts(), 0);
  await setEdition({ status: "TBA", startDate: new Date("2027-07-08") });
  assert.equal(await alerts(), 1);
});

test("daily and weekly cadence, provider failure, unsubscribe and replay do not leak deliveries", async () => {
  const queued = await db.artist.create({
    data: artist(`${prefix}-queued`, `Queued Artist ${prefix}`),
  });
  const weekly = await db.artist.create({
    data: artist(`${prefix}-weekly`, `Weekly Artist ${prefix}`),
  });
  await db.artistWatch.create({ data: prefs(queued.id, "DAILY") });
  await db.artistWatch.create({ data: prefs(weekly.id, "WEEKLY") });
  await publish(
    [],
    [`Unknown Artist ${prefix}`, `Queued Artist ${prefix}`, `Weekly Artist ${prefix}`],
  );
  const daily = await db.notificationDelivery.findFirstOrThrow({
    where: { userId, event: { artistId: queued.id } },
  });
  const week = await db.notificationDelivery.findFirstOrThrow({
    where: { userId, event: { artistId: weekly.id } },
  });
  assert.equal(daily.frequency, "DAILY");
  assert.equal(daily.nextAttemptAt?.getUTCHours(), 8);
  assert.equal(week.frequency, "WEEKLY");
  assert.equal(week.nextAttemptAt?.getUTCDay(), 1);
  assert.ok(daily.nextAttemptAt! > now);
  assert.ok(week.nextAttemptAt! > now);
  await db.notificationDelivery.update({
    where: { id: daily.id },
    data: { nextAttemptAt: new Date(0) },
  });
  providerStatus = 503;
  await dispatchDue("DAILY");
  const retry = await db.notificationDelivery.findUniqueOrThrow({ where: { id: daily.id } });
  assert.equal(retry.status, "PENDING");
  assert.equal(retry.attempts, 1);
  assert.ok(retry.nextAttemptAt! > new Date());
  await db.artistWatch.updateMany({
    where: { userId, artistId: queued.id },
    data: { enabled: false },
  });
  await db.artistWatch.deleteMany({ where: { userId, artistId: weekly.id } });
  await db.notificationDelivery.updateMany({
    where: { id: { in: [daily.id, week.id] } },
    data: { nextAttemptAt: new Date(0) },
  });
  const beforeCalls = calls.length;
  providerStatus = 202;
  await dispatchDue();
  assert.equal(calls.length, beforeCalls);
  assert.equal(
    await db.notificationDelivery.count({
      where: { id: { in: [daily.id, week.id] }, status: "SKIPPED" },
    }),
    2,
  );
  // An existing name event cannot be retroactively promoted to a canonical watch.
  await db.artistWatch.create({ data: prefs(weekly.id) });
  await publish(
    [],
    [`Unknown Artist ${prefix}`, `Queued Artist ${prefix}`, `Weekly Artist ${prefix}`],
  );
  assert.equal(
    await db.notificationDelivery.count({ where: { userId, event: { artistId: weekly.id } } }),
    1,
  );
});

test("manual reviewed publication uses the same canonical added-ID boundary", async () => {
  const added = await db.artist.create({
    data: artist(`${prefix}-admin`, `Admin Artist ${prefix}`),
  });
  await db.artistWatch.create({ data: prefs(added.id) });
  await database.transaction((tx) =>
    publishAdminFestivalChange(tx, {
      change: {
        id: randomUUID(),
        resourceKey: slug,
        field: "headliners",
        beforeValue: [],
        afterValue: [`Admin Artist ${prefix}`],
        parserRunId: null,
        sourceEvidence: { url: "https://official.example.test/" },
      },
      actorLabel: "fixture-editor",
    }),
  );
  assert.equal(
    await db.notificationDelivery.count({ where: { userId, event: { artistId: added.id } } }),
    1,
  );
});

test("activation, not row age, gates delayed fan-out and queued artist dispatch", async () => {
  const added = await db.artist.create({
    data: artist(`${prefix}-activation`, `Activation Artist ${prefix}`),
  });
  const cutoff = new Date("2020-01-02T00:00:00Z");
  const old = new Date("2020-01-01T00:00:00Z");
  const watch = await db.artistWatch.create({
    data: { ...prefs(added.id), enabled: false, createdAt: old, activatedAt: old },
  });
  const enabled = await db.artistWatch.update({
    where: { id: watch.id },
    data: { enabled: true },
  });
  assert.ok(enabled.activatedAt > cutoff);
  const edited = await db.artistWatch.update({
    where: { id: watch.id },
    data: { frequency: "DAILY" },
  });
  assert.deepEqual(edited.activatedAt, enabled.activatedAt, "cadence does not reset activation");
  const change = {
    dedupeKey: `${prefix}-activation-old`,
    festivalId: `${slug}:2027`,
    artistId: added.id,
    type: "ARTIST_ADDED" as const,
    title: "Fixture",
    message: "Fixture",
    occurredAt: cutoff,
  };
  const delayed = await recordChange(change, database, await stagedCutoff(cutoff));
  assert.equal(await db.notificationDelivery.count({ where: { eventId: delayed.id } }), 0);
  // Same active watch still receives future publications after a cadence edit.
  const future = await recordChange({ ...change, dedupeKey: `${prefix}-activation-new` });
  const delivery = await db.notificationDelivery.findFirstOrThrow({
    where: { eventId: future.id },
  });
  await db.notificationEvent.update({ where: { id: future.id }, data: { createdAt: cutoff } });
  await db.artistWatch.update({ where: { id: watch.id }, data: { enabled: false } });
  await db.artistWatch.update({ where: { id: watch.id }, data: { enabled: true } });
  await db.notificationDelivery.update({
    where: { id: delivery.id },
    data: { nextAttemptAt: old },
  });
  const beforeCalls = calls.length;
  await dispatchDue("DAILY");
  assert.equal(calls.length, beforeCalls, "re-enabling cannot resurrect a queued old alert");
  assert.equal(
    (await db.notificationDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).status,
    "SKIPPED",
  );
});

test("initial inserts use insertion time even inside a transaction older than publication", async () => {
  const added = await db.artist.create({
    data: artist(`${prefix}-initial-clock`, `Initial Clock Artist ${prefix}`),
  });
  const cutoff = await db.$transaction(async (tx) => {
    // Establish transaction time before a separate connection stages publication.
    const [transaction] = await tx.$queryRaw<Array<{ startedAt: Date }>>`
      SELECT timezone('UTC', CURRENT_TIMESTAMP) AS "startedAt"`;
    const staged = await db.notificationEvent.create({
      data: {
        dedupeKey: `${prefix}-clock-cutoff`,
        festivalId: `${slug}:2027`,
        type: "ARTIST_ADDED",
        title: "Fixture",
        message: "Fixture",
        occurredAt: new Date(),
      },
    });
    const watchId = randomUUID();
    const preferenceId = randomUUID();
    // Raw inserts exercise the persisted database defaults rather than Prisma's client clock.
    await tx.$executeRaw`INSERT INTO "ArtistWatch"
      (id, "userId", "artistId", channel, "updatedAt")
      VALUES (${watchId}, ${userId}, ${added.id}, 'EMAIL', clock_timestamp())`;
    await tx.$executeRaw`INSERT INTO "NotificationPreference"
      (id, "userId", "festivalId", "eventType", channel, "updatedAt")
      VALUES (${preferenceId}, ${userId}, ${slug + ":2027"}, 'ARTIST_ADDED', 'EMAIL', clock_timestamp())`;
    const watch = await tx.artistWatch.findUniqueOrThrow({ where: { id: watchId } });
    const preference = await tx.notificationPreference.findUniqueOrThrow({
      where: { id: preferenceId },
    });
    assert.ok(transaction.startedAt <= staged.createdAt, "transaction predates publication");
    // Keep the oracle at database precision: JS Date truncates distinct microseconds to equality.
    const [ordering] = await tx.$queryRaw<Array<{ artistAfter: boolean; festivalAfter: boolean }>>`
      SELECT w."activatedAt" > e."createdAt" AS "artistAfter",
        p."activatedAt" > e."createdAt" AS "festivalAfter"
      FROM "ArtistWatch" w, "NotificationPreference" p, "NotificationEvent" e
      WHERE w.id = ${watch.id} AND p.id = ${preference.id} AND e.id = ${staged.id}
    `;
    assert.ok(ordering.artistAfter, "initial artist activation must follow publication");
    assert.ok(ordering.festivalAfter, "initial festival activation must follow publication");
    return staged.createdAt;
  });
  const change = {
    festivalId: `${slug}:2027`,
    type: "ARTIST_ADDED" as const,
    title: "Fixture",
    message: "Fixture",
    occurredAt: cutoff,
  };
  for (const artistId of [added.id, undefined]) {
    const event = await recordChange(
      { ...change, artistId, dedupeKey: `${prefix}-clock-delayed-${artistId ?? "festival"}` },
      database,
      await stagedCutoff(cutoff),
    );
    assert.equal(await db.notificationDelivery.count({ where: { eventId: event.id, userId } }), 0);
  }
});

test("publication cutoffs use insertion time, not an older publication transaction clock", async () => {
  const added = await db.artist.create({
    data: artist(`${prefix}-publication-clock`, `Publication Clock Artist ${prefix}`),
  });
  const follower = await db.user.create({
    data: { email: `${prefix}-publication-clock@example.test`, emailVerifiedAt: new Date() },
  });
  const publication = await db.catalogPublication.findFirstOrThrow({
    where: { festivalSlug: slug },
  });
  const payload = {
    dedupeKey: `${prefix}-outbox-clock`,
    festivalId: `${slug}:2027`,
    type: "ARTIST_ADDED" as const,
    title: "Fixture",
    message: "Fixture",
    occurredAt: new Date(),
  };
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT CURRENT_TIMESTAMP`;
    const watch = await db.artistWatch.create({
      data: { ...prefs(added.id), userId: follower.id },
    });
    const preference = await db.notificationPreference.create({
      data: {
        userId: follower.id,
        festivalId: `${slug}:2027`,
        eventType: "ARTIST_ADDED",
        channel: "EMAIL",
      },
    });
    const rawEventId = randomUUID();
    await tx.$executeRaw`INSERT INTO "NotificationEvent"
      (id, "dedupeKey", "festivalId", type, title, message, "occurredAt")
      VALUES (${rawEventId}, ${prefix + "-raw-event-clock"}, ${payload.festivalId},
        'ARTIST_ADDED', 'Fixture', 'Fixture', clock_timestamp())`;
    const rawEvent = await tx.notificationEvent.findUniqueOrThrow({ where: { id: rawEventId } });
    assert.ok(rawEvent.createdAt >= watch.activatedAt, "event inserted after active artist opt-in");
    const event = await recordChange(
      { ...payload, dedupeKey: `${prefix}-event-clock`, artistId: added.id },
      await within(tx),
    );
    assert.ok(event.createdAt >= watch.activatedAt, "event inserted after active artist opt-in");
    assert.equal(
      await tx.notificationDelivery.count({ where: { eventId: event.id, userId: follower.id } }),
      1,
    );
    const outbox = await tx.ingestionNotificationOutbox.create({
      data: {
        publicationId: publication.id,
        dedupeKey: payload.dedupeKey,
        event: { ...payload, occurredAt: payload.occurredAt.toISOString() },
      },
    });
    assert.ok(
      outbox.createdAt >= preference.activatedAt,
      "outbox inserted after active festival opt-in",
    );
  });
  const { drainIngestionNotificationOutbox } =
    await import("../lib/ingestion/notification-outbox.ts");
  await drainIngestionNotificationOutbox(databaseOf(db));
  const event = await db.notificationEvent.findUniqueOrThrow({
    where: { dedupeKey: payload.dedupeKey },
  });
  assert.equal(
    await db.notificationDelivery.count({ where: { eventId: event.id, userId: follower.id } }),
    1,
  );
  await db.user.delete({ where: { id: follower.id } });
});

test("database microsecond cutoffs exclude later opt-ins without a JavaScript Date round trip", async () => {
  const added = await db.artist.create({
    data: artist(`${prefix}-micro`, `Micro Artist ${prefix}`),
  });
  const early = await db.user.create({
    data: { email: `${prefix}-micro-early@example.test`, emailVerifiedAt: now },
  });
  const late = await db.user.create({
    data: { email: `${prefix}-micro-late@example.test`, emailVerifiedAt: now },
  });
  for (const [user, fraction] of [
    [early, "123000"],
    [late, "123200"],
  ] as const) {
    const stamp = `2020-01-01 00:00:00.${fraction}`;
    await db.$executeRaw`INSERT INTO "ArtistWatch"
      (id, "userId", "artistId", channel, "activatedAt", "updatedAt")
      VALUES (${randomUUID()}, ${user.id}, ${added.id}, 'EMAIL', ${stamp}::timestamp, now())`;
    await db.$executeRaw`INSERT INTO "NotificationPreference"
      (id, "userId", "festivalId", "eventType", channel, "activatedAt", "updatedAt")
      VALUES (${randomUUID()}, ${user.id}, ${slug + ":2027"}, 'ARTIST_ADDED', 'EMAIL', ${stamp}::timestamp, now())`;
  }
  await db.$executeRawUnsafe(`CREATE FUNCTION fixture_micro_event() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW."createdAt" = timestamp '2020-01-01 00:00:00.123100'; RETURN NEW; END; $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER fixture_micro_event BEFORE INSERT ON "NotificationEvent"
    FOR EACH ROW EXECUTE FUNCTION fixture_micro_event()`);
  try {
    const payload = {
      festivalId: `${slug}:2027`,
      type: "ARTIST_ADDED" as const,
      title: "Fixture",
      message: "Fixture",
      occurredAt: now,
    };
    const direct = await recordChange({
      ...payload,
      artistId: added.id,
      dedupeKey: `${prefix}-micro-direct`,
    });
    assert.equal(
      await db.notificationDelivery.count({ where: { eventId: direct.id, userId: late.id } }),
      0,
      "later same-millisecond artist opt-in is excluded",
    );
    assert.equal(
      await db.notificationDelivery.count({ where: { eventId: direct.id, userId: early.id } }),
      1,
    );
    const publication = await db.catalogPublication.findFirstOrThrow({
      where: { festivalSlug: slug },
    });
    const outbox = await db.ingestionNotificationOutbox.create({
      data: {
        publicationId: publication.id,
        dedupeKey: `${prefix}-micro-outbox`,
        event: {},
        deliveredAt: now,
      },
    });
    await db.$executeRaw`UPDATE "IngestionNotificationOutbox"
      SET "createdAt" = timestamp '2020-01-01 00:00:00.123100' WHERE id = ${outbox.id}`;
    const delayed = await recordChange(
      { ...payload, dedupeKey: `${prefix}-micro-delayed` },
      database,
      {
        outboxId: outbox.id,
      },
    );
    assert.equal(
      await db.notificationDelivery.count({ where: { eventId: delayed.id, userId: late.id } }),
      0,
      "later same-millisecond festival opt-in is excluded",
    );
    assert.equal(
      await db.notificationDelivery.count({ where: { eventId: delayed.id, userId: early.id } }),
      1,
    );
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER fixture_micro_event ON "NotificationEvent"');
    await db.$executeRawUnsafe("DROP FUNCTION fixture_micro_event()");
    await db.user.deleteMany({ where: { id: { in: [early.id, late.id] } } });
  }
});
