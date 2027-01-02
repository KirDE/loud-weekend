import { databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import { decideChange, saveDraft } from "../lib/admin-store.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { db } from "./support/db.ts";
import { festivalMusicEvent } from "../lib/seo.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = `draft-${randomUUID().slice(0, 8)}`;
const typed = `Typed By Editor ${prefix}`;
let actor: { id: string; email: string };

test.before(async () => {
  const email = `${prefix}@example.test`;
  actor = await db.user.create({ data: { email }, select: { id: true, email: true } });
});
// The append-only audit keeps the user.
test.after(async () => {
  const resourceKey = { startsWith: prefix };
  await db.catalogPlaylistRefresh.deleteMany({ where: { festivalSlug: resourceKey } });
  await db.adminChange.deleteMany({ where: { resourceKey } });
  await db.adminDraft.deleteMany({ where: { resourceKey } });
  await db.adminResourceState.deleteMany({ where: { resourceKey } });
  await db.festival.deleteMany({ where: { slug: resourceKey } });
  await db.artist.deleteMany({ where: { slug: { contains: prefix } } });
  await db.$disconnect();
});

const headliner = (name: string, position: number) => ({
  billing: "HEADLINER" as const,
  position,
  artist: {
    create: {
      slug: name.toLowerCase().replaceAll(" ", "-"),
      name,
      aliases: [],
      genres: [],
      identityState: "LINKED" as const,
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  },
});

async function createFestival(name: string) {
  const slug = `${prefix}-${name.toLowerCase()}`;
  const opener = `Opener ${slug}`;
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Harbour Fest",
      country: "Germany",
      countryCode: "DE",
      city: "Harbour City",
      latitude: 53.5,
      longitude: 10,
      officialUrl: "https://harbour.example.test/",
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-06-10"),
          endDate: new Date("2027-06-12"),
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          ticketsUrl: "https://harbour.example.test/tickets",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date("2026-01-01"),
          lineup: { create: headliner(opener, 0) },
        },
      },
    },
    include: { editions: true },
  });
  return { slug, opener, id: festival.id, editionId: festival.editions[0].id };
}

async function queue(slug: string, values: Record<string, unknown>, resourceKind = "festival") {
  const input = { resourceKind, resourceKey: slug, baseRevision: 0, values };
  const { id } = await saveDraft(input, actor);
  return db.adminChange.findMany({ where: { draftId: id }, orderBy: { field: "asc" } });
}

const readFestival = (slug: string) =>
  db.festival.findUniqueOrThrow({
    where: { slug },
    include: {
      editions: {
        orderBy: { year: "asc" },
        include: { lineup: { orderBy: { position: "asc" }, include: { artist: true } } },
      },
    },
  });

async function assertConflict(slug: string, { id }: { id: string }) {
  const before = await readFestival(slug);
  const outcome = await decideChange(id, "approve", actor);
  assert.ok("conflict" in outcome, "The approval must report a conflict");
  assert.deepEqual(await readFestival(slug), before);
  const change = await db.adminChange.findUniqueOrThrow({
    where: { id },
    include: { draft: true },
  });
  assert.deepEqual([change.status, change.draft?.status], ["CONFLICT", "CONFLICT"]);
  assert.equal(await db.catalogPublication.count({ where: { sourceId: `admin:${id}` } }), 0);
}

test("a festival draft stores the catalogue values and the edition that it replaces", async () => {
  const { slug, opener, editionId } = await createFestival("baseline");
  const catalogue = {
    city: "Harbour City",
    country: "Germany",
    endDate: "2027-06-12",
    headliners: [opener],
    lineup: [],
    name: "Harbour Fest",
    officialUrl: "https://harbour.example.test/",
    startDate: "2027-06-10",
    status: "partial",
    ticketStatus: "unknown",
    ticketsUrl: "https://harbour.example.test/tickets",
  };
  const changes = await queue(slug, { ...catalogue, country: "DE" });
  assert.deepEqual(
    Object.fromEntries(changes.map(({ field, beforeValue }) => [field, beforeValue])),
    catalogue,
  );
  const { sourceEvidence, draftId } = changes[0];
  const binding = { kind: "festival-draft", draftId, editionId, editionYear: 2027 };
  assert.deepEqual(sourceEvidence, binding);
  await assert.rejects(queue(slug, { constructor: "x" }), /Unsupported festival field/);
  await assert.rejects(queue(`${slug}-missing`, { city: "x" }), /Select an existing festival/);
});

type Newer = { festival?: Prisma.FestivalUpdateInput; edition?: Prisma.FestivalEditionUpdateInput };
const link = "https://draft.example.test/";
const newerLink = "https://newer.example.test/";
const setlistPage = (name: string) => `https://www.setlist.fm/festivals/${name}-1a2b3c4d.html`;
const cases: [field: string, draft: string, newer: Newer, resourceKind?: string][] = [
  ["name", "Draft Fest", { festival: { name: "Newer Fest" } }],
  ["city", "Draft City", { festival: { city: "Newer City" } }],
  ["country", "AT", { festival: { country: "France", countryCode: "FR" } }],
  ["officialUrl", link, { festival: { officialUrl: newerLink } }, "link"],
  ["ticketsUrl", link, { edition: { ticketsUrl: newerLink } }, "link"],
  ["setlistUrl", setlistPage("draft"), { festival: { setlistUrl: setlistPage("newer") } }, "link"],
  ["startDate", "2027-06-11", { edition: { startDate: new Date("2027-06-09") } }],
  ["endDate", "2027-06-13", { edition: { endDate: new Date("2027-06-14") } }],
  ["status", "tba", { edition: { status: "CONFIRMED" } }],
  ["ticketStatus", "available", { edition: { ticketStatus: "SOLD_OUT" } }],
  [
    "headliners",
    `Opener ${prefix}-headliners\n${typed}`,
    { edition: { lineup: { create: headliner(`Newer ${prefix}`, 1) } } },
  ],
];
for (const [field, draft, newer, resourceKind] of cases)
  test(`approving an older ${field} draft keeps the newer catalogue value`, async () => {
    const { slug, id, editionId } = await createFestival(field);
    const [change] = await queue(slug, { [field]: draft }, resourceKind);
    if (newer.festival) await db.festival.update({ where: { id }, data: newer.festival });
    if (newer.edition)
      await db.festivalEdition.update({ where: { id: editionId }, data: newer.edition });
    await assertConflict(slug, change);
  });

test("a draft cannot be applied to a later current edition", async () => {
  const { slug, id, editionId } = await createFestival("rollover");
  const [change] = await queue(slug, { status: "confirmed" });
  await db.festivalEdition.update({
    where: { id: editionId },
    data: { recordState: "ARCHIVED", snapshotAt: new Date() },
  });
  await db.festivalEdition.create({
    data: {
      festivalId: id,
      year: 2028,
      status: "PARTIAL",
      ticketStatus: "UNKNOWN",
      recordState: "CURRENT",
      completeness: "TBA",
      sourceUpdatedAt: new Date(),
    },
  });
  await assertConflict(slug, change);
});

test("a pending draft without a stored catalogue value has to be queued again", async () => {
  const { slug, opener } = await createFestival("unbound");
  const values = { city: "Draft City", headliners: `${opener}\n${typed}` };
  const [unbound] = await queue(slug, { city: values.city });
  await db.adminChange.update({
    where: { id: unbound.id },
    data: { sourceEvidence: { kind: "operator-draft", draftId: unbound.draftId } },
  });
  await assertConflict(slug, unbound);

  for (const change of await queue(slug, values))
    assert.ok("decided" in (await decideChange(change.id, "approve", actor)));
  const { city, editions } = await readFestival(slug);
  assert.equal(city, values.city);
  assert.deepEqual(
    editions[0].lineup.map(({ artist }) => artist.name),
    [opener, typed],
  );
});

test("a draft of a value that is already published is not a conflict", async () => {
  const { slug, id } = await createFestival("published");
  const [change] = await queue(slug, { city: "Newer City" });
  await db.festival.update({ where: { id }, data: { city: "Newer City" } });
  const outcome = await decideChange(change.id, "approve", actor);
  assert.ok("decided" in outcome);
  assert.equal(outcome.decided.status, "APPROVED");
  assert.equal(outcome.decided.catalogPublicationId, null);
});

const invalidLinks = [
  "www.harbour.example.test",
  "//harbour.example.test/",
  "https:harbour.example.test",
  "ftp://harbour.example.test/",
  "https://editor@harbour.example.test/",
  `https://harbour.example.test/${"a".repeat(2048)}`,
];
for (const field of ["officialUrl", "ticketsUrl"] as const)
  test(`${field} accepts only a complete web address, also from an older draft`, async () => {
    const { slug } = await createFestival(`${field}-rule`);
    const before = await readFestival(slug);
    for (const value of invalidLinks)
      await assert.rejects(queue(slug, { [field]: value }, "link"), { code: "invalid_values" });

    const [change] = await queue(slug, { [field]: link }, "link");
    const { id } = change;
    await db.adminChange.update({ where: { id }, data: { afterValue: invalidLinks[0] } });
    await assert.rejects(decideChange(id, "approve", actor), { code: "invalid_values" });
    assert.deepEqual(await readFestival(slug), before);
    assert.deepEqual(await db.adminChange.findUnique({ where: { id }, select: { status: true } }), {
      status: "PENDING",
    });
  });

const approve = async ({ id }: { id: string }) =>
  assert.ok("decided" in (await decideChange(id, "approve", actor)));

test("a value that no approval can publish is refused when the draft is saved", async () => {
  const { slug } = await createFestival("refused");
  const refused = [
    { name: " " },
    { city: "" },
    { status: "cancelled" },
    { status: "constructor" },
    { ticketStatus: "" },
    { startDate: "2027-06-31" },
    { endDate: "12.06.2027" },
    { startDate: "2027-06-13" },
    { endDate: "2027-06-09" },
    { endDate: "2028-01-02" },
    { startDate: "2027-07-12", endDate: "2027-07-10" },
    { startDate: "2028-06-10", endDate: "2028-06-12" },
  ];
  for (const values of refused)
    await assert.rejects(
      queue(slug, { country: "AT", ...values }),
      { code: "invalid_values" },
      JSON.stringify(values),
    );
  const where = { resourceKey: slug };
  assert.equal(await db.adminDraft.count({ where }), 0);
  assert.equal(await db.adminChange.count({ where }), 0);
});

async function readDates(slug: string) {
  const [{ startDate, endDate }] = (await readFestival(slug)).editions;
  return [startDate, endDate].map((date) => date?.toISOString().slice(0, 10));
}

const moves = [
  ["later", "2027-06-17", "2027-06-19", "endDate"],
  ["earlier", "2027-06-03", "2027-06-05", "startDate"],
  ["open-end", "2027-06-17", "", "endDate"],
] as const;
for (const [name, startDate, endDate, first] of moves)
  test(`the approval of ${name} dates names the ${first} as the first one`, async () => {
    const { slug } = await createFestival(name);
    const changes = await queue(slug, { startDate, endDate });
    const [next] = changes.filter(({ field }) => field === first);
    const [later] = changes.filter(({ field }) => field !== first);
    await assert.rejects(decideChange(later.id, "approve", actor), {
      code: "other_date_first",
      message: `Approve the ${first === "endDate" ? "end" : "start"} date of this draft first`,
    });
    assert.deepEqual(await readDates(slug), ["2027-06-10", "2027-06-12"]);
    await approve(next);
    await approve(later);
    assert.deepEqual(await readDates(slug), [startDate, endDate || undefined]);
  });

test("dates across New Year move away without an end date, because neither date can go first", async () => {
  const { slug, editionId } = await createFestival("new-year");
  await db.festivalEdition.update({
    where: { id: editionId },
    data: { startDate: new Date("2027-12-30"), endDate: new Date("2028-01-02") },
  });
  const startDate = "2027-06-17";
  for (const { id } of await queue(slug, { startDate, endDate: "2027-06-19" }))
    await assert.rejects(decideChange(id, "approve", actor), { code: "invalid_values" });
  const [end, start] = await queue(slug, { startDate, endDate: "" });
  await approve(end);
  await approve(start);
  assert.deepEqual(await readDates(slug), [startDate, undefined]);
});

test("a date that does not fit without the rejected other date is still refused", async () => {
  const { slug } = await createFestival("half-move");
  const [end, start] = await queue(slug, { startDate: "2027-06-17", endDate: "2027-06-19" });
  await decideChange(end.id, "reject", actor);
  await assert.rejects(decideChange(start.id, "approve", actor), { code: "invalid_values" });
});

test("an empty ticket link removes the link, but the official link is required", async () => {
  const { slug } = await createFestival("emptied");
  await assert.rejects(queue(slug, { officialUrl: "" }, "link"), { code: "invalid_values" });
  const [change] = await queue(slug, { ticketsUrl: "" }, "link");
  await approve(change);
  assert.equal((await readFestival(slug)).editions[0].ticketsUrl, null);
});

test("an editor adds, corrects and removes the set list page without changing the edition", async () => {
  const { slug } = await createFestival("setlist");
  const readEdition = async () => {
    const { editions } = await readFestival(slug);
    // Every approval moves the time of the last check.
    return editions.map(({ sourceUpdatedAt: _checked, updatedAt: _stored, ...facts }) => facts);
  };
  const editions = await readEdition();
  await assert.rejects(queue(slug, { setlistUrl: link }, "link"), { code: "invalid_values" });
  for (const page of [setlistPage("first"), setlistPage("second"), ""]) {
    const { revision } = (await db.adminResourceState.findUnique({
      where: { resourceKind_resourceKey: { resourceKind: "LINK", resourceKey: slug } },
    })) ?? { revision: 0 };
    const input = { resourceKind: "link", resourceKey: slug, baseRevision: revision };
    const { id: draftId } = await saveDraft({ ...input, values: { setlistUrl: page } }, actor);
    const change = await db.adminChange.findFirstOrThrow({ where: { draftId } });
    await approve(change);
    assert.equal((await readFestival(slug)).setlistUrl, page || null);
    assert.deepEqual(await readEdition(), editions);
    const publication = await db.catalogPublication.findFirstOrThrow({
      where: { sourceId: `admin:${change.id}` },
    });
    assert.deepEqual(publication.fields, ["setlistUrl"]);
  }
});

async function readPlace(slug: string) {
  const { city, country, countryCode, latitude, longitude } = await readFestival(slug);
  return [city, country, countryCode, latitude, longitude];
}

test("the country name and code change together and clear the old coordinates", async () => {
  const { slug } = await createFestival("relocated");
  await assert.rejects(queue(slug, { country: "Austria" }), { code: "invalid_values" });
  const [city, country] = await queue(slug, { country: "AT", city: "Vienna" });
  assert.deepEqual([country.beforeValue, country.afterValue], ["Germany", "Austria"]);
  await approve(country);
  assert.deepEqual(await readPlace(slug), ["Harbour City", "Austria", "AT", null, null]);
  await approve(city);
  assert.deepEqual(await readPlace(slug), ["Vienna", "Austria", "AT", null, null]);

  const { festivals } = await readCatalog({ database: databaseOf(db) });
  const item = festivals.find((festival) => festival.slug === slug)!;
  assert.deepEqual(
    [item.country, item.countryCode, item.coordinates],
    ["Austria", "AT", undefined],
  );
  assert.deepEqual(festivalMusicEvent(item)?.location.address, {
    "@type": "PostalAddress",
    addressCountry: "AT",
    addressLocality: "Vienna",
  });
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { sourceId: `admin:${country.id}` },
  });
  assert.deepEqual(publication.fields, ["countryCode", "country"]);
  assert.deepEqual((publication.evidence as { changes: unknown }).changes, [
    {
      field: "country",
      before: "Germany",
      after: "Austria",
      clearedCoordinates: { latitude: 53.5, longitude: 10 },
    },
  ]);
});

test("choosing the country again corrects a code that does not match the name", async () => {
  const { slug, id } = await createFestival("mismatch");
  await db.festival.update({ where: { id }, data: { country: "Austria" } });
  const [change] = await queue(slug, { country: "AT" });
  await approve(change);
  assert.deepEqual(await readPlace(slug), ["Harbour City", "Austria", "AT", null, null]);
});

test("new coordinates are published only for the city and country of their draft", async () => {
  const { slug } = await createFestival("moved");
  for (const coordinates of ["Vienna", "48.2", "91, 16", "48, 181", 48])
    await assert.rejects(queue(slug, { coordinates }), { code: "invalid_values" });
  const values = { coordinates: " 48.2082, 16.3738 ", city: "Vienna", country: "AT" };
  const [city, coordinates, country] = await queue(slug, values);
  assert.deepEqual(coordinates.beforeValue, { latitude: 53.5, longitude: 10 });
  const refused = () =>
    assert.rejects(decideChange(coordinates.id, "approve", actor), { code: "catalogue_conflict" });
  await refused();
  assert.deepEqual(await readPlace(slug), ["Harbour City", "Germany", "DE", 53.5, 10]);
  await approve(city);
  await refused();
  assert.deepEqual(await readPlace(slug), ["Vienna", "Germany", "DE", null, null]);
  await approve(country);
  await approve(coordinates);
  assert.deepEqual(await readPlace(slug), ["Vienna", "Austria", "AT", 48.2082, 16.3738]);
});

test("a coordinates draft does not overwrite newer coordinates of the same place", async () => {
  const { slug, id } = await createFestival("located");
  const [change] = await queue(slug, { coordinates: "53.6, 10.1" });
  await db.festival.update({ where: { id }, data: { latitude: 53.7 } });
  await assertConflict(slug, change);
  const [emptied] = await queue(slug, { coordinates: "" });
  await approve(emptied);
  assert.deepEqual(await readPlace(slug), ["Harbour City", "Germany", "DE", null, null]);
});

const notice = "https://news.harbour.example.test/cancelled";
for (const [field, billing] of [
  ["lineup", "LINEUP"],
  ["headliners", "HEADLINER"],
] as const)
  test(`taking an act off the ${field} needs an official page and records it`, async () => {
    const { slug, opener, editionId } = await createFestival(`${field}-removal`);
    const [kept, gone] = [`Kept, ${slug}`, `Gone ${slug}`];
    const stored = field === "headliners" ? [opener, kept, gone] : [kept, gone];
    const create = [kept, gone].map((name) => ({
      ...headliner(name, stored.indexOf(name)),
      billing,
    }));
    await db.festivalEdition.update({ where: { id: editionId }, data: { lineup: { create } } });
    const names = async () =>
      (await readFestival(slug)).editions[0].lineup
        .filter((entry) => entry.billing === billing)
        .map(({ artist }) => artist.name);
    const remaining = stored.filter((name) => name !== gone);
    const values = { [field]: remaining.join("\n") };
    for (const proof of [{}, { removalNotice: "" }, { removalNotice: link }])
      await assert.rejects(queue(slug, { ...values, ...proof }), { code: "invalid_values" });
    await assert.rejects(queue(slug, { removalNotice: notice }), { code: "invalid_values" });

    const [city, change] = await queue(slug, { ...values, city: "Port", removalNotice: notice });
    const removal = { acts: [gone], noticeUrl: notice };
    assert.deepEqual([change.beforeValue, change.afterValue], [stored, remaining]);
    assert.deepEqual((change.sourceEvidence as { removal?: unknown }).removal, removal);
    assert.ok(!Object.hasOwn(city.sourceEvidence as object, "removal"));
    assert.deepEqual(await names(), stored);

    // A draft that was queued before the page was required.
    const [unproved] = await queue(slug, { ...values, removalNotice: notice });
    await db.adminChange.update({
      where: { id: unproved.id },
      data: { sourceEvidence: city.sourceEvidence! },
    });
    await assertConflict(slug, unproved);

    await approve(change);
    assert.deepEqual(await names(), remaining);
    const audit = await db.adminAuditEntry.findFirstOrThrow({
      where: { action: "CHANGE_APPROVED", metadata: { path: ["changeId"], equals: change.id } },
    });
    assert.deepEqual((audit.evidence as { removal?: unknown }).removal, removal);
    const publication = await db.catalogPublication.findUniqueOrThrow({
      where: { sourceId: `admin:${change.id}` },
    });
    assert.deepEqual((publication.evidence as { changes: unknown }).changes, [
      { field, added: [], removed: [gone] },
    ]);
  });
