import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sitemap from "../app/sitemap.ts";
import { readArrivalFacts } from "../lib/catalog/arrival-facts.ts";
import { readPublishedOfflineTrip } from "../lib/catalog/offline-trip.ts";
import { readPublicAnnouncements } from "../lib/catalog/public-history.ts";
import { createPublication } from "../lib/catalog/publication-effects.ts";
import { publishAdminFestivalChange } from "../lib/catalog/publication.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { readSharedPlanFestivals } from "../lib/catalog/shared-plan-festivals.ts";
import { readSocialPreview } from "../lib/catalog/social-preview.ts";
import { submitCorrection } from "../lib/correction-reports.ts";
import { readGroupTripFestivals } from "../lib/group-trip-festivals.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const prefix = "synthetic-archived-edition-";
const slug = prefix + randomUUID();
const past = {
  name: "Synthetic Past Name",
  city: "Past City",
  country: "Germany",
  officialUrl: "https://past.example.test/",
};
const next = {
  name: "Synthetic Next Name",
  city: "Next City",
  country: "Austria",
  officialUrl: "https://next.example.test/",
};

const clear = () =>
  db.$transaction([
    db.festival.deleteMany({ where: { slug: { startsWith: prefix } } }),
    db.artist.deleteMany({ where: { slug: { startsWith: prefix } } }),
    db.correctionReport.deleteMany({ where: { reporterHash: { startsWith: prefix } } }),
  ]);
test.before(clear);
test.after(async () => {
  await clear();
  await db.$disconnect();
});

const edition = async (year: number) => {
  const { editions } = await readCatalog({ database: databaseOf(db) });
  return editions.find((item) => item.slug === slug && item.editionYear === year)!;
};
const setState = (id: string, recordState: "ARCHIVED" | "CURRENT") =>
  db.festivalEdition.update({ where: { id }, data: { recordState } });

test("a new name, place and website leave an archived edition unchanged", async () => {
  const shared = {
    status: "CONFIRMED",
    ticketStatus: "UNKNOWN",
    completeness: "PARTIAL",
    sourceUpdatedAt: new Date("2027-01-01"),
  } as const;
  const festival = await db.festival.create({
    data: {
      ...past,
      slug,
      countryCode: "DE",
      latitude: 50,
      longitude: 10,
      editions: {
        create: [
          { ...shared, year: 2026, recordState: "ARCHIVED" },
          {
            ...shared,
            year: 2027,
            recordState: "CURRENT",
            snapshotAt: new Date("2027-08-01"),
            startDate: new Date("2027-07-01"),
            endDate: new Date("2027-07-03"),
            lineup: {
              create: {
                billing: "LINEUP",
                position: 0,
                artist: {
                  create: {
                    slug,
                    name: `Act ${slug}`,
                    identityState: "UNRESOLVED",
                    recentSetlists: [],
                    freshness: {},
                  },
                },
              },
            },
            arrivalFacts: {
              create: {
                editionYear: 2027,
                kind: "shuttle",
                countryCode: "DE",
                organizerHost: "past.example.test",
                descriptionEn: "Shuttle",
                descriptionDe: "Shuttle",
                descriptionRu: "Шаттл",
                sourceUrl: `${past.officialUrl}shuttle`,
                checkedOn: new Date("2027-01-01"),
              },
            },
          },
          { ...shared, year: 2028, recordState: "TRACKING" },
        ],
      },
    },
    include: { editions: { orderBy: { year: "asc" } } },
  });
  const [, { id: finished }, { id: following }] = festival.editions;
  const none = { none: "Fixture dates" };
  await createPublication(databaseOf(db), {
    source: "ADMIN",
    sourceId: `${slug}:dates`,
    festivalSlug: slug,
    editionId: finished,
    editionYear: 2027,
    actorLabel: "fixture",
    fields: ["startDate"],
    evidence: null,
    effects: { sourceNote: none, sourceClock: none, festivalAlert: none, playlist: none },
  });

  const archivedViews = async () => {
    const item = await edition(2027);
    const announcements = await readPublicAnnouncements(
      databaseOf(db),
      { country: "", artist: "", days: null, page: 1 },
      100,
    );
    return {
      item,
      arrival: await readArrivalFacts(databaseOf(db), item),
      offlineTrip: await readPublishedOfflineTrip(slug, 2027, databaseOf(db)),
      preview: await readSocialPreview("festivals", slug, "en", 2027),
      announcement: announcements.entries.find((entry) => entry.slug === slug),
      groupTrip: (await readGroupTripFestivals(databaseOf(db), [finished])).get(finished),
      sharedPlan: await readSharedPlanFestivals(databaseOf(db), [slug]),
      sitemap: (await sitemap()).find(({ url }) => url.endsWith(`/festivals/${slug}/2027/`)),
    };
  };

  await setState(finished, "ARCHIVED");
  await setState(following, "CURRENT");
  const before = await archivedViews();
  for (const [view, value] of Object.entries(before)) assert.ok(value, view);
  assert.equal(before.arrival.length, 1);
  assert.equal(before.sharedPlan.length, 1);
  for (const [field, afterValue] of Object.entries(next))
    await databaseOf(db).transaction((tx) =>
      publishAdminFestivalChange(tx, {
        actorLabel: "fixture",
        change: {
          id: `${slug}:${field}`,
          resourceKey: slug,
          field,
          beforeValue: null,
          afterValue,
          sourceEvidence: null,
          parserRunId: null,
        },
      }),
    );
  await db.festival.update({
    where: { slug },
    data: { countryCode: "AT", latitude: 48, longitude: 14 },
  });
  await setState(finished, "ARCHIVED");

  const { name, city, country, officialUrl, coordinates } = await edition(2028);
  assert.deepEqual({ name, city, country, officialUrl }, next);
  assert.deepEqual(coordinates, { latitude: 48, longitude: 14 });

  assert.deepEqual(await archivedViews(), before);
  assert.equal((await edition(2026)).name, past.name);

  // Readers can report a mistake with the website of that year or with the present one.
  for (const website of [past.officialUrl, next.officialUrl])
    assert.equal(
      await submitCorrection(
        databaseOf(db),
        {
          target: "edition",
          slug,
          year: 2027,
          kind: "DATE",
          sourceUrl: `${website}history`,
          notes: "",
          website: "",
        },
        slug,
      ),
      "accepted",
    );

  // A correction of the past edition reaches neither the festival nor its other editions.
  await db.editionArchivedFestival.update({
    where: { editionId: finished },
    data: { city: "Corrected City" },
  });
  assert.equal((await edition(2027)).city, "Corrected City");
  assert.equal((await edition(2028)).city, next.city);

  await setState(following, "ARCHIVED");
  await setState(finished, "CURRENT");
  assert.equal((await edition(2027)).city, next.city, "a current edition follows its festival");
});
