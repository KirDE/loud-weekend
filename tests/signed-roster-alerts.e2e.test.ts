import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { EditionRecordState } from "@prisma/client";
import {
  publishReviewedLineupAdditions,
  publishReviewedRosterAdditions,
} from "../lib/catalog/publication.ts";
import { databaseOf } from "./support/prisma-client.mjs";
import { db } from "./support/db.ts";
import { notificationEventsForChanges } from "../lib/ingestion/notification-events.ts";
import { drainIngestionNotificationOutbox } from "../lib/ingestion/notification-outbox.ts";
import { dispatchDue } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { within } from "./support/transaction-bridge.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = `signed-roster-${randomUUID()}`;
const editionYear = 2027;
const officialUrl = "https://festival.example.test/";
const observedAt = new Date().toISOString();
const originalFetch = globalThis.fetch;
const messages: string[] = [];

/** A festival without a line-up. One user follows its new acts. */
async function followedFestival(key: string, recordState: EditionRecordState = "CURRENT") {
  const festivalSlug = `${prefix}-${key}`;
  const { editions } = await db.festival.create({
    data: {
      slug: festivalSlug,
      name: `Fixture ${key}`,
      officialUrl,
      country: "Germany",
      countryCode: "DE",
      genres: [],
      editions: {
        create: {
          year: editionYear,
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          completeness: "PARTIAL",
          recordState,
          sourceUpdatedAt: new Date(0),
        },
      },
    },
    include: { editions: true },
  });
  await db.user.create({
    data: {
      email: `${festivalSlug}@example.test`,
      emailVerifiedAt: new Date(),
      notificationPreferences: {
        create: {
          festivalId: festivalSlug,
          eventType: "ARTIST_ADDED",
          channel: "EMAIL",
          frequency: "IMMEDIATE",
        },
      },
    },
  });
  return { festivalSlug, editionId: editions[0].id };
}

const createActs = (names: string[]) =>
  db.artist.createManyAndReturn({
    data: names.map((name) => ({
      slug: `${prefix}-${randomUUID()}`,
      name,
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    })),
  });

const decision = (festival: Awaited<ReturnType<typeof followedFestival>>) => ({
  ...festival,
  sourceId: `recipe-review:${randomUUID()}`,
  editionYear,
  evidence: {},
});
const group = (acts: { id: string }[]) => ({
  artistIds: acts.map(({ id }) => id),
  lineupSource: { url: officialUrl, observedAt },
});

/** Send what the decisions left in the outbox and return the texts. */
async function deliver() {
  messages.length = 0;
  await drainIngestionNotificationOutbox(databaseOf(db));
  await dispatchDue();
  return messages;
}

test.before(async () => {
  // Alerts and followers of earlier suites would join these runs.
  await db.ingestionNotificationOutbox.deleteMany({ where: { deliveredAt: null } });
  await db.notificationDelivery.deleteMany();
  await db.notificationPreference.deleteMany();
  process.env.EMAIL_WEBHOOK_URL = "https://provider.example.test/email";
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), process.env.EMAIL_WEBHOOK_URL);
    messages.push(JSON.parse(String(init?.body)).text);
    return new Response("fixture receiver", { status: 202 });
  };
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  // Publications are append-only. Leave no work, followers or acts for later suites.
  const own = { startsWith: prefix };
  await db.catalogPlaylistRefresh.deleteMany({ where: { festivalSlug: own } });
  await db.user.deleteMany({ where: { email: own } });
  await db.notificationEvent.deleteMany({ where: { festivalId: own } });
  await db.lineupEntry.deleteMany({ where: { artist: { slug: own } } });
  await db.artist.deleteMany({ where: { slug: own } });
  await db.$disconnect();
});

test("a large first line-up from a signed decision is one message", async () => {
  const festival = await followedFestival("first");
  const names = Array.from({ length: 90 }, (_, index) => `Band ${index + 1}`);
  const acts = await createActs(names);
  await databaseOf(db).transaction((tx) =>
    publishReviewedRosterAdditions(tx, {
      ...decision(festival),
      headliners: group(acts.slice(0, 2)),
      lineup: group(acts.slice(2)),
    }),
  );
  const [text, ...others] = await deliver();
  assert.deepEqual(others, []);
  const [, listed, link] = text.match(/^New artists \(90\): (.*)\n(.*)\n/) ?? [];
  assert.deepEqual(listed?.split(", ").sort(), names.toSorted());
  assert.equal(link, `https://loudweekend.eu/festivals/${festival.festivalSlug}/2027/`);
});

test("a reviewer's addition has the alert of an import, and the same act alerts once", async () => {
  const festival = await followedFestival("once");
  const [headliner, act] = await createActs([`Headliner ${prefix}`, `Act ${prefix}`]);
  // The import worker makes the alerts of its own changes with this function.
  const imported = notificationEventsForChanges(
    { slug: festival.festivalSlug, name: "Fixture once", editionYear },
    [
      {
        kind: "headliner_added",
        field: "headliners",
        after: headliner.name,
        reviewRequired: false,
      },
      { kind: "artist_added", field: "lineup", after: act.name, reviewRequired: false },
    ],
    observedAt,
  );
  const staged = async (publicationId?: string) =>
    (
      await db.ingestionNotificationOutbox.findMany({
        where: { publicationId },
        orderBy: { dedupeKey: "desc" },
      })
    ).map(({ event }) => event);

  const signed = await databaseOf(db).transaction((tx) =>
    publishReviewedRosterAdditions(tx, {
      ...decision(festival),
      headliners: group([headliner]),
      lineup: group([act]),
    }),
  );
  assert.deepEqual(await staged(signed?.id), imported);
  assert.equal((await deliver()).length, 1);

  await db.lineupEntry.deleteMany({ where: { artistId: act.id } });
  const repeated = await databaseOf(db).transaction((tx) =>
    publishReviewedLineupAdditions(tx, { ...decision(festival), ...group([act]) }),
  );
  assert.deepEqual(await staged(repeated?.id), imported.slice(1));
  assert.deepEqual(await deliver(), []);
});

test("a decision for an archived or hidden edition alerts nobody", async () => {
  for (const recordState of ["ARCHIVED", "TRACKING"] as const) {
    const festival = await followedFestival(recordState.toLowerCase(), recordState);
    const [first, second] = await createActs([`First ${recordState}`, `Second ${recordState}`]);
    const publications = await db.$transaction(async (tx) => [
      await publishReviewedRosterAdditions(await within(tx), {
        ...decision(festival),
        lineup: group([first]),
      }),
      await publishReviewedLineupAdditions(await within(tx), {
        ...decision(festival),
        ...group([second]),
      }),
    ]);
    for (const publication of publications)
      assert.partialDeepStrictEqual(publication?.omittedEffects, {
        festivalAlert: "Only a current edition alerts the followers of its festival",
      });
  }
  assert.deepEqual(await deliver(), []);
});
