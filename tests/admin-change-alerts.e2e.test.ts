// test-suite: catalog-db
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { decideChange, saveDraft } from "../lib/admin-store.ts";
import { db } from "../lib/db.ts";
import type { PublishedNotificationEvent } from "../lib/ingestion/notification-events.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = `admin-alert-${randomUUID().slice(0, 8)}`;
const [opener, closer, guest] = ["Opener", "Closer", "Guest"].map((name) => `${name} ${prefix}`);
const slugOf = (name: string) => name.toLowerCase().replaceAll(" ", "-");
let actor: { id: string; email: string };

test.before(async () => {
  const email = `${prefix}@example.test`;
  actor = await db.user.create({ data: { email }, select: { id: true, email: true } });
  await db.artist.createMany({
    data: [opener, closer, guest].map((name) => ({
      slug: slugOf(name),
      name,
      aliases: [],
      genres: [],
      identityState: "LINKED" as const,
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    })),
  });
});
// The append-only audit and publications stay. Leave no work, alerts or artists for later suites.
test.after(async () => {
  const slug = { startsWith: prefix };
  await db.catalogPlaylistRefresh.deleteMany({ where: { festivalSlug: slug } });
  await db.ingestionNotificationOutbox.deleteMany({
    where: { publication: { festivalSlug: slug } },
  });
  await db.notificationEvent.deleteMany({ where: { festivalId: slug } });
  await db.adminChange.deleteMany({ where: { resourceKey: slug } });
  await db.adminDraft.deleteMany({ where: { resourceKey: slug } });
  await db.adminResourceState.deleteMany({ where: { resourceKey: slug } });
  await db.festival.deleteMany({ where: { slug } });
  await db.artist.deleteMany({ where: { slug: { in: [opener, closer, guest].map(slugOf) } } });
  await db.$disconnect();
});

/** A festival from 10 to 12 June with two headliners, a draft of the given fields and a way to queue more. */
async function queueDraft(name: string, values: Record<string, unknown>) {
  const slug = `${prefix}-${name}`;
  const billed = (artist: string, position: number) => ({
    billing: "HEADLINER" as const,
    position,
    artist: { connect: { slug: slugOf(artist) } },
  });
  const { editions } = await db.festival.create({
    data: {
      slug,
      name: "Harbour Fest",
      country: "Testland",
      countryCode: "DE",
      officialUrl: "https://harbour.example.test/",
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-06-10"),
          endDate: new Date("2027-06-12"),
          status: "PARTIAL",
          ticketStatus: "AVAILABLE",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date("2027-01-01"),
          lineup: { create: [billed(opener, 0), billed(closer, 1)] },
        },
      },
    },
    include: { editions: true },
  });
  const queue = async (values: Record<string, unknown>, baseRevision: number) => {
    // A draft that takes acts off a list needs a page of the festival.
    const draft = { removalNotice: "https://harbour.example.test/news/", ...values };
    const input = { resourceKind: "festival", resourceKey: slug, baseRevision, values: draft };
    const { id: draftId } = await saveDraft(input, actor);
    return async (field: string, decision: "approve" | "reject", correction?: boolean) => {
      const { id } = await db.adminChange.findFirstOrThrow({ where: { draftId, field } });
      return decideChange(id, decision, actor, correction);
    };
  };
  return { slug, editionId: editions[0].id, decide: await queue(values, 0), queue };
}

/** Alerts for followers of the festival, as the publication stores them in the outbox. */
async function festivalAlerts(slug: string) {
  const rows = await db.ingestionNotificationOutbox.findMany({
    where: { publication: { festivalSlug: slug } },
  });
  const events = rows.map(({ event }) => event as unknown as PublishedNotificationEvent);
  assert.ok(events.every(({ festivalId }) => festivalId === `${slug}:2027`));
  return events.map(({ type, message }) => `${type} ${message}`).sort();
}
/** Alerts for followers of a single artist. They are recorded without the outbox. */
async function artistAlerts(slug: string) {
  const where = { festivalId: `${slug}:2027`, artistId: { not: null } };
  return (await db.notificationEvent.findMany({ where })).map(({ message }) => message);
}
const guestAlert = `${guest} — Harbour Fest 2027`;

test("approved changes create one alert each with the matching type", async () => {
  const values = {
    headliners: [opener, guest],
    ticketStatus: "sold_out",
    endDate: "2027-06-13",
    city: "New City",
  };
  const { slug, decide } = await queueDraft("types", values);
  for (const field of Object.keys(values)) assert.ok("decided" in (await decide(field, "approve")));
  assert.deepEqual(await festivalAlerts(slug), [
    `ARTIST_ADDED artist added: ${guest}`,
    `ARTIST_CANCELLED artist cancelled: ${closer}`,
    "FESTIVAL_DATE_MOVED festival dates moved: 2027-06-10 to 2027-06-13",
    "TICKETS_SOLD_OUT festival pass sold out",
  ]);
  assert.deepEqual(await artistAlerts(slug), [guestAlert]);
});

test("an artist who moves to the other list of the draft is neither cancelled nor added", async () => {
  const { slug, decide } = await queueDraft("move", {
    headliners: [],
    lineup: [closer, guest],
  });
  await decide("headliners", "approve");
  await decide("lineup", "approve");
  assert.deepEqual(await festivalAlerts(slug), [
    `ARTIST_ADDED artist added: ${guest}`,
    `ARTIST_CANCELLED artist cancelled: ${opener}`,
  ]);
  assert.deepEqual(await artistAlerts(slug), [guestAlert]);
});

test("a rejected move cancels the artist who already left the first list", async () => {
  const { slug, decide } = await queueDraft("removal", { headliners: [opener], lineup: [closer] });
  await decide("headliners", "approve");
  await decide("lineup", "reject");
  assert.deepEqual(await festivalAlerts(slug), [`ARTIST_CANCELLED artist cancelled: ${closer}`]);
});

test("a move that an import completes first is not a cancellation", async () => {
  const move = { headliners: [opener], lineup: [closer] };
  const { slug, editionId, decide } = await queueDraft("imported-move", move);
  await decide("headliners", "approve");
  const { id: artistId } = await db.artist.findUniqueOrThrow({ where: { slug: slugOf(closer) } });
  await db.lineupEntry.create({ data: { editionId, artistId, billing: "LINEUP", position: 0 } });
  assert.ok("decided" in (await decide("lineup", "approve")));
  assert.deepEqual(await festivalAlerts(slug), []);
});

test("roster changes that a correction took back are not announced later", async () => {
  const wrong = { headliners: [opener, guest], lineup: [] };
  const { slug, decide, queue } = await queueDraft("repair", wrong);
  await decide("headliners", "approve");
  const repair = await queue({ headliners: [opener, closer] }, 1);
  await repair("headliners", "approve", true);
  assert.ok("conflict" in (await decide("lineup", "approve")));
  assert.deepEqual(await festivalAlerts(slug), []);
});

test("a date that a later draft replaced is not announced again", async () => {
  const dates = { startDate: "2027-06-11", endDate: "2027-06-13" };
  const { slug, decide, queue } = await queueDraft("replaced-date", dates);
  await decide("endDate", "approve");
  const later = await queue({ endDate: "2027-06-14" }, 1);
  await later("endDate", "approve");
  await decide("startDate", "reject");
  assert.deepEqual(await festivalAlerts(slug), [
    "FESTIVAL_DATE_MOVED festival dates moved: 2027-06-10 to 2027-06-14",
  ]);
});

const settled = [
  ["approved", {}, "approve", "2027-06-11 to 2027-06-13"],
  ["rejected", {}, "reject", "2027-06-10 to 2027-06-13"],
  ["already published", { startDate: "2027-06-11" }, "approve", "2027-06-11 to 2027-06-13"],
  ["in conflict", { startDate: "2027-06-09" }, "approve", "2027-06-09 to 2027-06-13"],
  ["approved over a new end", { endDate: "2027-06-14" }, "approve", "2027-06-11 to 2027-06-14"],
] as const;
for (const [outcome, imported, decision, interval] of settled)
  test(`two dates create one alert after the second one is ${outcome}`, async () => {
    const { slug, editionId, decide } = await queueDraft(outcome.replaceAll(" ", "-"), {
      startDate: "2027-06-11",
      endDate: "2027-06-13",
    });
    await decide("endDate", "approve");
    assert.deepEqual(await festivalAlerts(slug), []);
    const data = Object.entries(imported).map(([field, date]) => [field, new Date(date)]);
    await db.festivalEdition.update({ where: { id: editionId }, data: Object.fromEntries(data) });
    await decide("startDate", decision);
    assert.deepEqual(await festivalAlerts(slug), [
      `FESTIVAL_DATE_MOVED festival dates moved: ${interval}`,
    ]);
  });

test("a correction creates no alert, and the audit and the publication keep the mark", async () => {
  const { slug, decide } = await queueDraft("correction", {
    headliners: [opener, guest],
    ticketStatus: "sold_out",
  });
  await decide("headliners", "approve", true);
  assert.deepEqual([await festivalAlerts(slug), await artistAlerts(slug)], [[], []]);
  await decide("ticketStatus", "approve");
  assert.deepEqual(await festivalAlerts(slug), ["TICKETS_SOLD_OUT festival pass sold out"]);
  const audits = await db.adminAuditEntry.findMany({
    where: { resourceKey: slug, action: "CHANGE_APPROVED" },
    orderBy: { createdAt: "asc" },
  });
  const publications = await db.catalogPublication.findMany({
    where: { festivalSlug: slug },
    orderBy: { createdAt: "asc" },
  });
  for (const records of [
    audits.map(({ metadata }) => metadata),
    publications.map(({ evidence }) => evidence),
  ])
    assert.deepEqual(
      records.map((record) => (record as { correction?: boolean }).correction),
      [true, undefined],
    );
});
