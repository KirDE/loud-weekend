import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readEditionHistory } from "../lib/catalog/public-history.ts";
import { importTimetable } from "../lib/catalog/timetable-import.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = `timetable-import-${randomUUID()}`;
const officialUrl = "https://harbour.example.test/";
const sourceUrl = `${officialUrl}timetable`;
const set = {
  date: "2027-06-10",
  stage: "Pier",
  start: "18:00",
  artist: "Opener",
  timeZone: "Europe/Berlin",
  status: "scheduled" as const,
  sourceUrl,
  observedAt: "2026-12-01T10:00:00.000Z",
};
const lastSet = { ...set, date: "2027-06-12", artist: "Closer" };

test.before(async () => {
  const edition = (year: number, recordState: "CURRENT" | "ARCHIVED") => ({
    year,
    recordState,
    startDate: new Date(`${year}-06-10`),
    endDate: new Date(`${year}-06-12`),
    status: "PARTIAL" as const,
    ticketStatus: "UNKNOWN" as const,
    completeness: "PARTIAL" as const,
    sourceUpdatedAt: new Date("2026-01-01"),
  });
  await db.festival.create({
    data: {
      slug,
      name: "Harbour Fest",
      country: "Testland",
      countryCode: "DE",
      genres: [],
      officialUrl,
      editions: { create: [edition(2026, "ARCHIVED"), edition(2027, "CURRENT")] },
    },
  });
});
// The append-only audit and publications stay. Leave no alerts for later suites.
test.after(async () => {
  await db.ingestionNotificationOutbox.deleteMany({
    where: { publication: { festivalSlug: slug } },
  });
  await db.festival.deleteMany({ where: { slug } });
  await db.$disconnect();
});

async function readRecords(editionYear: number) {
  const { id } = await db.festivalEdition.findFirstOrThrow({
    where: { year: editionYear, festival: { slug } },
  });
  const publications = await db.catalogPublication.findMany({
    where: { festivalSlug: slug, editionYear },
    include: { notificationOutbox: true, playlistRefresh: true },
    orderBy: { createdAt: "asc" },
  });
  return {
    publications,
    audits: await db.adminAuditEntry.findMany({
      where: { action: "timetable.publish", target: id },
      orderBy: { createdAt: "asc" },
    }),
    alerts: publications.flatMap(({ notificationOutbox }) =>
      notificationOutbox.map(({ event }) => event as { [key: string]: unknown }),
    ),
    history: await readEditionHistory(databaseOf(db), slug, editionYear, officialUrl),
  };
}
const counts = ({
  publications,
  audits,
  alerts,
  history,
}: Awaited<ReturnType<typeof readRecords>>) =>
  [publications, audits, alerts, history].map(({ length }) => length);

test("an applied timetable has a publication, an audit entry and history; only the first one alerts", async () => {
  const input = { festivalSlug: slug, editionYear: 2027, entries: [lastSet, set] };
  assert.equal((await importTimetable(databaseOf(db), input)).changed, 1);
  assert.deepEqual(counts(await readRecords(2027)), [0, 0, 0, 0], "a preview records nothing");

  const applied = await importTimetable(databaseOf(db), input, false);
  const first = await readRecords(2027);
  assert.deepEqual(counts(first), [1, 1, 1, 1]);
  const [publication] = first.publications;
  assert.deepEqual(publication.fields, ["timetable"]);
  assert.equal(publication.playlistRefresh, null);
  assert.deepEqual(publication.evidence, {
    sourceUrls: [sourceUrl],
    beforeCount: 0,
    afterCount: 2,
    beforeHash: applied.beforeHash,
    afterHash: applied.afterHash,
  });
  assert.equal(first.audits[0].resourceKey, slug);
  assert.deepEqual(first.audits[0].beforeValue, []);
  const row = { ...set, sourcePerformanceId: null, startsAt: null, endsAt: null };
  assert.deepEqual(first.audits[0].afterValue, [row, { ...row, ...lastSet }]);
  const [alert] = first.alerts;
  assert.equal(alert.type, "TIMETABLE_PUBLISHED");
  assert.equal(alert.festivalId, `${slug}:2027`);
  assert.equal(alert.title, "Harbour Fest");
  assert.equal(alert.message, "timetable published: 2027-06-10 to 2027-06-12");
  assert.deepEqual(first.history, [
    { publishedAt: publication.createdAt.toISOString(), categories: ["timetable"] },
  ]);

  await importTimetable(databaseOf(db), input, false);
  assert.deepEqual(counts(await readRecords(2027)), [1, 1, 1, 1], "a repeat records nothing");

  const observedAt = "2026-12-02T10:00:00.000Z";
  const entries = input.entries.map((entry) => ({ ...entry, observedAt }));
  assert.equal((await importTimetable(databaseOf(db), { ...input, entries }, false)).changed, 1);
  assert.deepEqual(counts(await readRecords(2027)), [1, 1, 1, 1], "a new check is no change");
  const stored = await db.timetablePerformance.findMany({
    where: { edition: { festival: { slug } } },
  });
  assert.deepEqual(
    new Set(stored.map((item) => item.observedAt?.toISOString())),
    new Set([observedAt]),
  );

  const moved = [{ ...entries[0], start: "19:00" }, entries[1]];
  await importTimetable(databaseOf(db), { ...input, entries: moved }, false);
  const changed = await readRecords(2027);
  assert.deepEqual(counts(changed), [2, 2, 1, 2], "a changed timetable has no second alert");
  assert.deepEqual(
    [changed.audits[1].beforeValue, changed.audits[1].afterValue].map((rows) =>
      (rows as { start: string }[]).map(({ start }) => start),
    ),
    [
      ["18:00", "18:00"],
      ["18:00", "19:00"],
    ],
  );
});

test("the timetable of an archived edition is recorded without an alert", async () => {
  const entries = [{ ...set, date: "2026-06-10" }];
  await importTimetable(databaseOf(db), { festivalSlug: slug, editionYear: 2026, entries }, false);
  assert.deepEqual(counts(await readRecords(2026)), [1, 1, 0, 1]);
});
