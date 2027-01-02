import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { importLineupDays } from "../lib/catalog/lineup-days-import.ts";
import { importTimetable } from "../lib/catalog/timetable-import.ts";
import {
  publishAdminFestivalChange,
  publishReviewedRosterAdditions,
} from "../lib/catalog/publication.ts";
import { notificationEventsForChanges } from "../lib/ingestion/notification-events.ts";
import type { IngestionResult } from "../lib/ingestion/types.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { publishStaged, stageCandidate } from "./support/staged-candidate.ts";
import { databaseOf } from "../lib/database.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = `synthetic-effects-${randomUUID()}`;
const name = "Synthetic Effects";
const editionYear = 2027;
const sourceUrl = "https://festival.example.test/2027/";
const [startDate, endDate] = ["2027-07-31", "2027-08-02"];
const acts = ["Imported", "Reviewed", "Edited"].map((act) => ({
  name: `${act} ${slug}`,
  slug: `${act.toLowerCase()}-${slug}`,
}));
const [imported, reviewed, edited] = acts;
let editionId: string;

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

/** An old mark without evidence. A further act disproves it. */
const markComplete = () =>
  db.festivalEdition.update({
    where: { id: editionId },
    data: { completeness: "COMPLETE" },
  });

const writers = {
  async "automatic import"() {
    await markComplete();
    const observedAt = hoursAgo(3);
    const result: IngestionResult = {
      schemaVersion: 1,
      festivalSlug: slug,
      sourceUrl,
      fetchedAt: observedAt,
      changes: [
        { kind: "artist_added", field: "lineup", after: imported.name, reviewRequired: false },
      ],
      candidate: {
        schemaVersion: 1,
        festivalSlug: slug,
        sourceUrl,
        fetchedAt: observedAt,
        lineup: [imported.name],
        evidence: [{ field: "lineup", sourceUrl, observedAt, excerpt: imported.name }],
        warnings: [],
        observedEditionYears: [editionYear],
      },
      publishable: true,
      reviewReasons: [],
    };
    const { id: attemptId } = await stageCandidate(db, result);
    await publishStaged(db, {
      attemptId,
      result,
      sourceCommit: "test",
      // The import worker supplies the alerts of its own changes.
      notificationEvents: notificationEventsForChanges(
        { slug, name, editionYear },
        result.changes,
        observedAt,
      ),
    });
  },
  async "signed roster decision"() {
    const { id } = await db.artist.findUniqueOrThrow({ where: { slug: reviewed.slug } });
    await markComplete();
    await databaseOf(db).transaction((tx) =>
      publishReviewedRosterAdditions(
        tx,
        {
          sourceId: `recipe-review:${randomUUID()}`,
          editionId,
          festivalSlug: slug,
          editionYear,
          lineup: {
            artistIds: [id],
            lineupSource: { url: sourceUrl, observedAt: hoursAgo(2) },
          },
          evidence: {},
        },
        { advanceSourceClock: true },
      ),
    );
  },
  async "line-up day import"() {
    const document = {
      festivalSlug: slug,
      editionYear,
      startDate,
      endDate,
      sourceUrl,
      observedAt: hoursAgo(1),
      entries: [{ artistSlug: imported.slug, dates: [startDate], status: "announced" }],
    };
    await importLineupDays(databaseOf(db), document, false);
  },
  async "timetable import"() {
    const performance = {
      date: startDate,
      stage: "Main stage",
      start: "18:00",
      artist: imported.name,
      timeZone: "Europe/Berlin",
      status: "scheduled" as const,
      sourceUrl,
      observedAt: hoursAgo(1),
    };
    await importTimetable(
      databaseOf(db),
      { festivalSlug: slug, editionYear, entries: [performance] },
      false,
    );
  },
  async "administrator change"() {
    const beforeValue = [imported.name, reviewed.name];
    await databaseOf(db).transaction((tx) =>
      publishAdminFestivalChange(tx, {
        change: {
          id: randomUUID(),
          resourceKey: slug,
          field: "lineup",
          beforeValue,
          afterValue: [...beforeValue, edited.name],
          sourceEvidence: { kind: "operator-draft" },
          parserRunId: null,
        },
        actorLabel: "fixture-editor",
      }),
    );
  },
};

type Outcome = {
  effects: Record<string, boolean>;
  artistFollowers: boolean;
  omittedEffects: unknown;
  fields: string[];
  completeness: string;
};
const outcomes: Record<string, Outcome> = {};

const readState = async () => ({
  edition: await db.festivalEdition.findUniqueOrThrow({ where: { id: editionId } }),
  notes: await db.editionProvenance.count({ where: { editionId } }),
  // Only artist watches store their events here; festival alerts wait in the outbox.
  artistEvents: await db.notificationEvent.count({
    where: { festivalId: `${slug}:${editionYear}` },
  }),
});

test.before(async () => {
  for (const act of acts)
    await db.artist.create({
      data: {
        ...act,
        genres: [],
        identityState: "LINKED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
      },
    });
  const { editions } = await db.festival.create({
    data: {
      slug,
      name,
      officialUrl: "https://festival.example.test/",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      catalogOrder: 9997,
      editions: {
        create: {
          year: editionYear,
          startDate: new Date(startDate),
          endDate: new Date(endDate),
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          completeness: "PARTIAL",
          recordState: "CURRENT",
          sourceUpdatedAt: new Date(0),
        },
      },
    },
    include: { editions: true },
  });
  editionId = editions[0].id;
  const seen: string[] = [];
  for (const [writer, publish] of Object.entries(writers)) {
    const before = await readState();
    await publish();
    const after = await readState();
    const receipt = await db.catalogPublication.findFirstOrThrow({
      where: { festivalSlug: slug, id: { notIn: seen } },
      include: { playlistRefresh: true, notificationOutbox: true },
    });
    seen.push(receipt.id);
    outcomes[writer] = {
      effects: {
        sourceNote: after.notes > before.notes,
        sourceClock: after.edition.sourceUpdatedAt > before.edition.sourceUpdatedAt,
        festivalAlert: receipt.notificationOutbox.length > 0,
        playlist: receipt.playlistRefresh !== null,
      },
      artistFollowers: after.artistEvents > before.artistEvents,
      omittedEffects: receipt.omittedEffects,
      fields: receipt.fields,
      completeness: after.edition.completeness,
    };
  }
});
test.after(async () => {
  // Captures and publications are append-only. Leave no work, alerts or artists for later suites.
  await db.catalogPlaylistRefresh.deleteMany({ where: { festivalSlug: slug } });
  await db.ingestionNotificationOutbox.deleteMany({
    where: { publication: { festivalSlug: slug } },
  });
  await db.notificationEvent.deleteMany({ where: { festivalId: `${slug}:${editionYear}` } });
  await db.festivalSource.updateMany({ where: { festivalSlug: slug }, data: { enabled: false } });
  await db.editionLineupDayAllocation.deleteMany({ where: { editionId } });
  await db.lineupEntry.deleteMany({ where: { editionId } });
  await db.artist.deleteMany({ where: { slug: { in: acts.map((act) => act.slug) } } });
  await db.$disconnect();
});

test("each writer keeps its own effects of a catalogue change", () => {
  const effects = (
    sourceNote: boolean,
    sourceClock: boolean,
    festivalAlert: boolean,
    playlist: boolean,
  ) => ({ sourceNote, sourceClock, festivalAlert, playlist });
  assert.deepEqual(
    Object.fromEntries(Object.entries(outcomes).map(([writer, item]) => [writer, item.effects])),
    {
      "automatic import": effects(false, true, true, true),
      "signed roster decision": effects(true, true, true, false),
      "line-up day import": effects(false, false, false, false),
      "timetable import": effects(false, false, true, false),
      "administrator change": effects(false, true, true, true),
    },
  );
  assert.deepEqual(
    Object.entries(outcomes).flatMap(([writer, item]) => (item.artistFollowers ? [writer] : [])),
    ["automatic import", "signed roster decision", "administrator change"],
  );
});

test("a further act removes a complete mark, and the receipt says so", () => {
  for (const writer of ["automatic import", "signed roster decision"]) {
    const { fields, completeness } = outcomes[writer];
    assert.deepEqual(fields, ["lineup", "completeness"], writer);
    assert.equal(completeness, "PARTIAL", writer);
  }
});

test("the receipt names the reason for each effect that was left out", () => {
  for (const [writer, { effects, omittedEffects }] of Object.entries(outcomes)) {
    assert.ok(omittedEffects, writer);
    const omitted = Object.keys(effects).filter((effect) => !effects[effect]);
    assert.deepEqual(Object.keys(omittedEffects).sort(), omitted.sort(), writer);
    for (const reason of Object.values(omittedEffects)) assert.match(reason, /\w/, writer);
  }
});
