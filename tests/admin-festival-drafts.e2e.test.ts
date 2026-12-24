import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import { decideChange, saveDraft } from "../lib/admin-store.ts";
import { db } from "../lib/db.ts";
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
      country: "Testland",
      countryCode: "DE",
      city: "Harbour City",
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
          sourceUpdatedAt: new Date("2027-01-01"),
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
    country: "Testland",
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
  const changes = await queue(slug, catalogue);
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
const cases: [field: string, draft: string, newer: Newer, resourceKind?: string][] = [
  ["name", "Draft Fest", { festival: { name: "Newer Fest" } }],
  ["city", "Draft City", { festival: { city: "Newer City" } }],
  ["country", "Draftland", { festival: { country: "Newerland" } }],
  ["officialUrl", link, { festival: { officialUrl: newerLink } }, "link"],
  ["ticketsUrl", link, { edition: { ticketsUrl: newerLink } }, "link"],
  ["startDate", "2027-06-11", { edition: { startDate: new Date("2027-06-09") } }],
  ["endDate", "2027-06-13", { edition: { endDate: new Date("2027-06-14") } }],
  ["status", "tba", { edition: { status: "CONFIRMED" } }],
  ["ticketStatus", "available", { edition: { ticketStatus: "SOLD_OUT" } }],
  ["headliners", typed, { edition: { lineup: { create: headliner(`Newer ${prefix}`, 1) } } }],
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
