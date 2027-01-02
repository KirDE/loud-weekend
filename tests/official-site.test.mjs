import assert from "node:assert/strict";
import test from "node:test";
import { publicArrivalFacts } from "../lib/catalog/arrival-facts.ts";
import { publicCampingFacts } from "../lib/catalog/camping-facts.ts";
import { summarizeDataQuality } from "../lib/catalog/data-quality.ts";
import { readFestivalOverview } from "../lib/catalog/festival-overviews.ts";
import { readSaleStart } from "../lib/catalog/sale-start.ts";
import { publicFestivalVenue } from "../lib/catalog/festival-venues.ts";
import { importLineupDays } from "../lib/catalog/lineup-days-import.ts";
import { readEditionHistory } from "../lib/catalog/public-history.ts";
import { importTimetable } from "../lib/catalog/timetable-import.ts";
import { officialCorrectionUrl } from "../lib/correction-report-input.ts";
import { isOnOfficialSite, officialSiteHost } from "../lib/official-site.ts";
import { sameOfficialSite } from "../lib/submission-edition-link.ts";

const host = "festival.example.test";
const official = `https://${host}/`;
// Every row is a page address and the official address it is checked against.
const addresses = {
  same: [`${official}2027/page`, official],
  wwwPage: [`https://www.${host}/2027/page`, official],
  wwwOfficial: [`${official}2027/page`, `https://www.${host}/`],
  otherHost: ["https://other.example.test/page", official],
  otherSubdomain: [`https://shop.${host}/page`, official],
  nestedSubdomain: [`https://day.shop.${host}/page`, official],
  parentDomain: ["https://example.test/page", official],
  prefixedHost: [`https://www-${host}/page`, official],
  suffixedHost: [`https://${host}.other.test/page`, official],
  doubleWww: [`https://www.www.${host}/page`, official],
  httpPage: [`http://${host}/page`, official],
  httpOfficial: [`${official}page`, `http://${host}/`],
  portPage: [`https://${host}:8443/page`, official],
  portOfficial: [`${official}page`, `https://${host}:8443/`],
  userPage: [`https://user@${host}/page`, official],
  userOfficial: [`${official}page`, `https://user@${host}/`],
  queryPage: [`${official}page?preview=1`, official],
  emptyQueryPage: [`${official}page?`, official],
  fragmentPage: [`${official}page#day`, official],
  queryOfficial: [`${official}page`, `${official}?lang=en`],
  outsideOfficialPath: [`${official}page`, `${official}2027/`],
  invalidPage: ["not a URL", official],
  invalidOfficial: [`${official}page`, "not a URL"],
};

const year = 2027;
const date = "2027-07-31";
const day = new Date(`${date}T00:00:00Z`);
const observedAt = "2026-10-01T10:00:00.000Z";
const text = { descriptionEn: "Text", descriptionDe: "Text", descriptionRu: "Text" };
const place = { editionYear: year, city: "Sample City", countryCode: "DE" };
const fact = { ...place, ...text, organizerHost: host, checkedOn: day };
const performance = {
  date,
  stage: "Main Stage",
  start: "20:00",
  artist: "Sample act",
  timeZone: "Europe/Berlin",
  status: "scheduled",
  sourcePerformanceId: "performance-1",
  observedAt,
};
/** A Prisma 8 client whose every query finds the same row. */
const storing = (row) => {
  const query = { where: () => query, select: () => query, first: async () => row };
  return { orm: { public: { EditionOverview: query, EditionSaleStart: query } } };
};
const reads = (edition) => ({
  $transaction: (run) =>
    run({
      $queryRaw: async () => [],
      festivalEdition: {
        findFirstOrThrow: async () => edition,
        findUniqueOrThrow: async () => edition,
      },
    }),
});
const checkTimetable = (sourceUrl, officialUrl, previousUrl) => {
  const previous = {
    ...performance,
    artistName: performance.artist,
    date: day,
    status: "ANNOUNCED",
    sourceUrl: previousUrl,
    observedAt: new Date(observedAt),
  };
  const edition = {
    startDate: day,
    endDate: day,
    festival: { officialUrl },
    timetable: [previous],
  };
  const entries = [{ ...performance, sourceUrl }];
  return importTimetable(reads(edition), { festivalSlug: "sample", editionYear: year, entries });
};
const accepts = (run) =>
  run().then(
    () => true,
    () => false,
  );
const quality = (record) =>
  summarizeDataQuality(
    {
      festivals: [
        {
          editionYear: year,
          startDate: date,
          endDate: date,
          status: "confirmed",
          headliners: [],
          lineup: [],
          ticketStatus: "unknown",
          ...record,
        },
      ],
      editions: [],
    },
    Date.parse("2026-11-01"),
  );

const callers = {
  sharedRule: isOnOfficialSite,
  reviewedSubdomain: (page, site) => isOnOfficialSite(page, site, { reviewedSubdomain: true }),
  arrival: (sourceUrl, officialUrl) =>
    publicArrivalFacts({ ...place, officialUrl }, [{ ...fact, kind: "TRAIN", sourceUrl }]).length,
  camping: (sourceUrl, officialUrl) =>
    publicCampingFacts({ ...place, officialUrl }, [{ ...fact, field: "showers", sourceUrl }])
      .length,
  venue: (sourceUrl, officialUrl) =>
    publicFestivalVenue({ ...fact, name: "Field", sourceUrl }, { ...place, officialUrl }),
  overview: (sourceUrl, officialUrl) =>
    readFestivalOverview(storing({ ...fact, sourceUrls: [sourceUrl] }), { ...place, officialUrl }),
  saleStart: (sourceUrl, officialUrl) =>
    readSaleStart(storing({ ...fact, opensOn: "2099-01-01", sourceUrl }), {
      ...place,
      officialUrl,
      ticketStatus: "not_on_sale",
    }),
  correction: (sourceUrl, officialUrl) => officialCorrectionUrl(sourceUrl, [null, officialUrl]),
  submission: sameOfficialSite,
  // The stored row uses the official address, so the import also compares the two sources.
  timetableImport: (sourceUrl, officialUrl) =>
    accepts(() => checkTimetable(sourceUrl, officialUrl, officialUrl)),
  timetableQuality: (sourceUrl, officialUrl) =>
    quality({ officialUrl, timetable: [{ ...performance, sourceUrl }] }).timetable,
  lineupImport: (sourceUrl, officialUrl) => {
    const act = { artistId: "act", status: "ANNOUNCED", artist: { id: "act", slug: "sample-act" } };
    const edition = {
      startDate: day,
      endDate: day,
      festival: { officialUrl },
      lineup: [act],
      lineupDays: [],
    };
    return accepts(() =>
      importLineupDays(reads(edition), {
        festivalSlug: "sample",
        editionYear: year,
        startDate: date,
        endDate: date,
        sourceUrl,
        observedAt,
        entries: [{ artistSlug: "sample-act", dates: [date], status: "announced" }],
      }),
    );
  },
  lineupQuality: (sourceUrl, officialUrl) =>
    quality({ officialUrl, lineupDays: [{ dates: [date], sourceUrl, observedAt }] })
      .lineupDayCoverage,
  lineupHistory: async (sourceUrl, officialUrl) => {
    const receipt = {
      source: "ADMIN",
      sourceId: "lineup-days:fixture",
      createdAt: day,
      affectedArtistIds: [],
      fields: ["lineupDays"],
      evidence: { sourceUrl },
    };
    const database = {
      catalogPublication: { findMany: async () => [receipt] },
      ingestionDiff: { findMany: async () => [] },
      artist: { findMany: async () => [] },
    };
    const [entry] = await readEditionHistory(database, "sample", year, officialUrl);
    return entry.sourceUrl === sourceUrl;
  },
};

test("every official-site check accepts exactly the addresses that it documents", async (t) => {
  const everywhere = ["same", "wwwPage", "wwwOfficial"];
  const facts = [
    ...everywhere,
    "queryPage",
    "emptyQueryPage",
    "fragmentPage",
    "queryOfficial",
    "outsideOfficialPath",
  ];
  const lineup = [...everywhere, "emptyQueryPage", "queryOfficial", "outsideOfficialPath"];
  const timetable = [...facts, "httpOfficial"];
  const expected = {
    sharedRule: facts,
    // Without one `www.`, the doubled form is an immediate subdomain as well.
    reviewedSubdomain: [...facts, "otherSubdomain", "doubleWww"],
    arrival: facts,
    camping: facts,
    venue: facts,
    saleStart: facts,
    overview: [...everywhere, "emptyQueryPage", "outsideOfficialPath"],
    correction: [...lineup, "httpOfficial"],
    submission: [
      ...facts.filter((name) => name !== "outsideOfficialPath"),
      "httpPage",
      "httpOfficial",
    ],
    timetableImport: timetable,
    timetableQuality: timetable,
    lineupImport: lineup,
    lineupQuality: lineup,
    lineupHistory: [...everywhere, "queryOfficial", "outsideOfficialPath"],
  };
  const names = Object.keys(addresses);
  for (const [caller, decide] of Object.entries(callers))
    await t.test(caller, async () => {
      const accepted = [];
      for (const name of names) if (await decide(...addresses[name])) accepted.push(name);
      assert.deepEqual(
        accepted,
        names.filter((name) => expected[caller].includes(name)),
      );
    });
});

test("an identified performance still cannot move to another organizer host", async () => {
  await assert.rejects(
    checkTimetable(`${official}page`, official, "https://other.example.test/page"),
    /organizer source hosts/,
  );
});

test("the stored organizer host has one form and exists only for a usable address", () => {
  assert.equal(officialSiteHost(`https://www.${host}/page?day=1`), host);
  assert.equal(officialSiteHost(`${official}page`, { plain: true }), host);
  assert.equal(officialSiteHost(`http://${host}/`, { http: true }), host);
  assert.equal(officialSiteHost(`http://${host}/`), undefined);
  assert.equal(officialSiteHost(`${official}?day=1`, { plain: true }), undefined);
  assert.equal(officialSiteHost("not a URL"), undefined);
});
