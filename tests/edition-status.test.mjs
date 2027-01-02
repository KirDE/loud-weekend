import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "esbuild";
import { socialPreviewMetadata } from "../lib/social-preview.ts";
import { editionKey } from "../lib/catalog/freshness.ts";
import { editionOnHiatus } from "../lib/edition-lifecycle.ts";
import { lineupDayProfileSlugs, lineupProfiles } from "../lib/festival-lineup.ts";
import { editionRecordCompleteness } from "../lib/edition-status.ts";
import { readEditionHistory } from "../lib/catalog/public-history.ts";
import { EditionHistory } from "../components/EditionHistory.tsx";
import { StructuredData } from "../components/StructuredData.tsx";
import { FestivalEditionContent } from "../components/PublicCatalogPages.tsx";
import { parseSeasonYear, publicSeasonEditions } from "../lib/catalog/seasons.ts";
import { canonicalPath, festivalDescription, festivalMusicEvent } from "../lib/seo.ts";
import { notificationEventsForChanges } from "../lib/ingestion/notification-events.ts";
import { ticketPresentation } from "../lib/tickets.ts";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { LanguageProvider, translate } from "../components/LanguageProvider.tsx";

function makeEdition(overrides = {}) {
  return {
    slug: "synthetic-fest",
    name: "Synthetic Fest",
    country: "Germany",
    countryCode: "DE",
    editionYear: 2027,
    recordState: "tracking",
    completeness: "tba",
    status: "tba",
    ticketStatus: "unknown",
    headliners: [],
    lineup: [],
    officialUrl: "https://example.test/",
    updatedAt: "2026-10-08T00:00:00Z",
    genres: [],
    provenance: [
      {
        field: "edition",
        url: "https://example.test/",
        note: "Reviewed synthetic edition",
        checkedAt: "2026-11-28T00:00:00Z",
      },
    ],
    snapshotAt: overrides.recordState === "archived" ? "2026-11-01T00:00:00Z" : undefined,
    ...overrides,
  };
}

// Execute the real route and its JSX with only the database-backed readers and Next boundary
// stubbed. Unexpected imports fail closed, so this cannot reach a database.
const source = await readFile(
  new URL("../app/festivals/[slug]/[year]/page.tsx", import.meta.url),
  "utf8",
);
const { code: outputText } = await transform(source, {
  loader: "tsx",
  format: "cjs",
  jsx: "automatic",
  target: "es2022",
});
const require = createRequire(import.meta.url);
function loadPage(
  editions,
  artists = [],
  campingReads = [],
  observations = {},
  { editionPlaylists = {}, readFailures = async () => ({}) } = {},
) {
  const module = { exports: {} };
  const db = {};
  const dependencies = {
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/navigation": {
      notFound() {
        throw new Error("NEXT_NOT_FOUND");
      },
    },
    "@/lib/festival-lineup": { lineupDayProfileSlugs, lineupProfiles },
    "@/lib/social-preview": { socialPreviewMetadata },
    "@/lib/request-language": { requestLanguage: async () => "en" },
    "@/lib/catalog/arrival-facts": {
      readArrivalFacts: async () => {
        assert.notEqual(observations.denyReads, true);
        return [];
      },
    },
    "@/lib/catalog/playlist-refresh-readback": { getPlaylistRefreshFailures: readFailures },
    "@/lib/catalog/freshness": { editionKey },
    "@/lib/notification-providers": { notificationDeliveryReady: () => false },
    "@/lib/edition-lifecycle": { editionOnHiatus },
    "@/lib/catalog/festival-overviews": {
      readFestivalOverview: async (client, item) => {
        assert.notEqual(observations.denyReads, true);
        assert.equal(client, db);
        assert.equal(item.recordState, "current");
        assert.ok(!editionOnHiatus(item));
        observations.reads?.push(item);
        return observations.overview;
      },
    },
    "@/lib/catalog/sale-start": {
      readSaleStart: async (client, item) => {
        assert.notEqual(observations.denyReads, true);
        assert.equal(client, db);
        assert.equal(item.recordState, "current");
        assert.ok(!editionOnHiatus(item));
        return observations.saleStart;
      },
    },
    "@/lib/catalog/camping-facts": {
      readCampingFacts: async (client, edition) => {
        assert.notEqual(observations.denyReads, true);
        assert.equal(client, db);
        campingReads.push(edition);
        return observations.camping ?? [];
      },
    },
    "@/lib/catalog/field-changes": {
      readFieldChanges: async (client, slug, year) => {
        assert.notEqual(observations.denyReads, true);
        assert.equal(client, db);
        assert.ok(
          editions.some((edition) => edition.slug === slug && edition.editionYear === year),
        );
        return [];
      },
    },
    "@/lib/catalog/repository": {
      getCatalog: async () => ({
        editions,
        artists,
        pastArtists: [],
        editionPlaylists,
        discoveryLineups: { artistSlugsByFestival: {}, legacyFavoriteSlugs: {} },
      }),
    },
    "@/lib/seo": { canonicalPath, festivalDescription, festivalMusicEvent },
    "@/components/PublicCatalogPages": { FestivalEditionContent },
    "@/components/EditionHistory": { EditionHistory },
    "@/components/StructuredData": { StructuredData },
    "@/lib/catalog/seasons": { parseSeasonYear, publicSeasonEditions },
    "@/lib/db": { db },
    "@/lib/catalog/public-history": {
      readEditionHistory: async (client, slug, year, officialUrl) => {
        assert.notEqual(observations.denyReads, true);
        assert.equal(client, db);
        assert.ok(
          editions.some(
            (edition) =>
              edition.slug === slug &&
              edition.editionYear === year &&
              edition.officialUrl === officialUrl,
          ),
        );
        return [];
      },
    },
  };
  new Function("require", "module", "exports", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(dependencies, id), `Unexpected route dependency: ${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
  );
  assert.equal(module.exports.dynamic, "force-dynamic");
  return Object.assign(module.exports.default, {
    generateMetadata: module.exports.generateMetadata,
  });
}

async function renderEdition(
  item,
  editions = [item],
  language = "en",
  artists = [],
  playlistOptions,
) {
  const page = loadPage(editions, artists, [], {}, playlistOptions);
  const body = await page({
    params: Promise.resolve({ slug: item.slug, year: String(item.editionYear) }),
  });
  return renderToStaticMarkup(
    createElement(
      LanguageProvider,
      { initialLanguage: language },
      createElement(LocalPlannerProvider, null, body),
    ),
  );
}

test("stale TBA completeness derives only a partial record from published facts", () => {
  for (const facts of [
    {
      startDate: "2027-07-07",
      endDate: "2027-07-10",
      headliners: ["AMON AMARTH"],
      lineup: ["Artist"],
    },
    { startDate: "2027-07-07", endDate: "2027-07-10" },
    { startDate: "2027-07-07" },
    { headliners: ["AMON AMARTH"] },
    { lineup: ["Artist"] },
  ]) {
    const item = Object.freeze(
      makeEdition({
        ...facts,
        headliners: Object.freeze(facts.headliners ?? []),
        lineup: Object.freeze(facts.lineup ?? []),
      }),
    );
    const before = structuredClone(item);
    assert.equal(editionRecordCompleteness(item), "partial");
    assert.deepEqual(item, before);
  }
});

test("genuine TBA retains its label regardless of status or ticket availability", () => {
  for (const status of ["tba", "partial", "confirmed"]) {
    for (const ticketStatus of ["unknown", "unavailable", "available", "low"]) {
      assert.equal(editionRecordCompleteness(makeEdition({ status, ticketStatus })), "tba");
    }
  }
  assert.equal(editionRecordCompleteness(makeEdition({ startDate: "", endDate: "" })), "tba");
});

test("explicit non-TBA completeness keeps existing labels with or without published facts", () => {
  for (const completeness of ["partial", "complete"]) {
    for (const facts of [{}, { startDate: "2027-07-07", lineup: ["Artist"] }]) {
      assert.equal(
        editionRecordCompleteness(makeEdition({ completeness, ...facts })),
        completeness,
      );
    }
  }
});

test(
  "canonical Rockharz route renders known dates and all 30 arti" +
    "sts with a partial badge despite stale TBA",
  async () => {
    const item = makeEdition({
      slug: "rockharz",
      name: "Rockharz",
      startDate: "2027-07-07",
      endDate: "2027-07-10",
      status: "partial",
      ticketStatus: "unavailable",
      headliners: ["AMON AMARTH"],
      lineup: Array.from({ length: 29 }, (_, index) => `Published Artist ${index + 1}`),
    });
    const before = structuredClone(item);
    const html = await renderEdition(item, [
      makeEdition(),
      makeEdition({ ...item, editionYear: 2026, completeness: "complete" }),
      item,
    ]);
    assert.match(html, /<h1>Rockharz 2027<\/h1>/);
    assert.match(html, /<p class="detailDate">Wed, July 7 – Sat, July 10, 2027<\/p>/);
    assert.match(html, /<span class="status partial">partial record<\/span>/);
    const list = (name) => html.match(new RegExp(`<ul class="${name}"[^>]*>(.*?)</ul>`))[1];
    assert.equal(list("headlinerGrid"), "<li><span>AMON AMARTH</span></li>");
    assert.equal(
      list("lineupGrid"),
      item.lineup.map((artist) => `<li><span>${artist}</span></li>`).join(""),
    );
    assert.doesNotMatch(html, /Catalogue record pending|complete record|No current acts listed/);
    assert.deepEqual(item, before);
  },
);

test("canonical genuine TBA route retains badge, missing dates, and empty tracking lineup", async () => {
  const html = await renderEdition(makeEdition());
  assert.match(html, /<span class="status tba">Catalogue record pending<\/span>/);
  assert.match(html, /<p class="detailDate">No confirmed dates yet<\/p>/);
  assert.match(html, /No current acts listed/);
  assert.match(html, /This is an explicit tracking state, not an empty confirmed lineup\./);
  assert.doesNotMatch(html, /lineupGrid|partial record|complete record/);
});

test("canonical route preserves partial facts and explicit completeness for other festivals", async () => {
  for (const facts of [
    { startDate: "2027-07-07" },
    { headliners: ["Headliner"] },
    { lineup: ["Lineup Artist"] },
  ]) {
    const html = await renderEdition(makeEdition(facts));
    assert.match(html, /<span class="status partial">partial record<\/span>/);
    assert.doesNotMatch(html, /Catalogue record pending|complete record/);
    if (!facts.startDate) assert.match(html, /No confirmed dates yet/);
    if (!facts.headliners && !facts.lineup) assert.match(html, /No current acts listed/);
  }
  for (const completeness of ["partial", "complete"]) {
    const html = await renderEdition(makeEdition({ completeness, status: "confirmed" }));
    assert.ok(
      html.includes(
        `<span class="status ${completeness === "complete" ? "confirmed" : "partial"}">${completeness} record</span>`,
      ),
    );
  }
});

test("edition route keeps partial facts and localized badges in DE and RU", async () => {
  const item = makeEdition({
    startDate: "2027-07-07",
    endDate: "2027-07-10",
    headliners: ["AMON AMARTH"],
  });
  const before = structuredClone(item);
  for (const [language, badge, dates] of [
    ["de", "unvollständiger Datensatz", /<p class="detailDate">Mi\., 7\. – Sa\., 10\. Juli 2027</],
    ["ru", "частичная запись", /<p class="detailDate">ср, 7 – сб, 10 июля 2027\sг\.</],
  ]) {
    const html = await renderEdition(item, [item], language);
    assert.ok(html.includes('<span class="status partial">' + badge + "</span>"));
    assert.match(html, dates);
    assert.ok(html.includes("<span>AMON AMARTH</span>"));
    assert.doesNotMatch(html, /partial record|Catalogue record pending/);
  }
  assert.deepEqual(item, before);
});

test("the edition route links to the main festival page only when a current edition opens it", async () => {
  const mainPage = /href="\/festivals\/synthetic-fest\/?"/;
  const archived = makeEdition({ editionYear: 2026, recordState: "archived" });
  const current = makeEdition({ recordState: "current" });
  const elsewhere = makeEdition({ slug: "other-fest", recordState: "current" });
  for (const item of [archived, current])
    assert.match(await renderEdition(item, [archived, current]), mainPage);
  assert.doesNotMatch(await renderEdition(archived, [archived, elsewhere]), mainPage);
});

test("canonical route still rejects a missing edition", async () => {
  await assert.rejects(renderEdition(makeEdition(), []), /NEXT_NOT_FOUND/);
});

test("edition detail accepts only the canonical year for a recorded edition", async () => {
  const editions = [2026, 2027, 2028].map((editionYear) =>
    makeEdition({ editionYear, recordState: editionYear === 2026 ? "archived" : "current" }),
  );
  const page = loadPage(editions);
  for (const year of ["02027", "2027.0", " 2027", "202A", "0000", "2029"]) {
    await assert.rejects(
      page({ params: Promise.resolve({ slug: editions[0].slug, year }) }),
      /NEXT_NOT_FOUND/,
    );
  }
  for (const item of editions) {
    assert.match(
      await renderEdition(item, editions),
      new RegExp(`<h1>${item.name} ${item.editionYear}</h1>`),
    );
  }
});

test("canonical edition links only resolved catalogue identities without modifying its lineup", async () => {
  const item = makeEdition({
    recordState: "current",
    headliners: ["New Headliner"],
    lineup: ["Known Support", "Archive-only Artist"],
  });
  const before = structuredClone(item);
  for (const language of ["en", "de", "ru"]) {
    const html = await renderEdition(item, [item], language, [
      { name: "New Headliner", slug: "canonical-headliner-identity" },
      { name: "Known Support", slug: "canonical-support-identity" },
    ]);
    assert.match(html, /<a href="\/artists\/canonical-headliner-identity\/?">New Headliner<\/a>/);
    assert.match(html, /<a href="\/artists\/canonical-support-identity\/?">Known Support<\/a>/);
    assert.ok(html.includes("<span>Archive-only Artist</span>"));
    assert.doesNotMatch(html, /artists\/(?:undefined|new-headliner|archive-only-artist)/);
  }
  assert.deepEqual(item, before);
});

test("a final lineup remains distinct from record completeness", async () => {
  for (const [language, label] of [
    ["en", "Full lineup verified"],
    ["de", "Vollständiges Line-up bestätigt"],
    ["ru", "Полный лайнап подтверждён"],
  ]) {
    const item = makeEdition({
      finalLineup: true,
      lineup: ["Verified Artist"],
      completeness: "partial",
    });
    assert.ok((await renderEdition(item, [item], language)).includes(label));
    const legacy = makeEdition({
      status: "confirmed",
      lineup: item.lineup,
      completeness: "complete",
    });
    assert.ok(!(await renderEdition(legacy, [legacy], language)).includes(label));
  }
});

test("edition route reads camping only for the selected current edition outside hiatus", async () => {
  const current = makeEdition({ recordState: "current" });
  const archived = makeEdition({ recordState: "archived", editionYear: 2026 });
  const tracking = makeEdition({ editionYear: 2028 });
  const paused = makeEdition({
    slug: "synthetic-paused",
    recordState: "current",
    editionLifecycle: {
      festivalSlug: "synthetic-paused",
      editionYear: 2027,
      lifecycle: "hiatus",
      announcedReturnYear: null,
      alternativeEvent: null,
      sourceUrl: "https://example.test/",
      observedAt: "2026-10-08T00:00:00.000Z",
      approvedAt: "2026-10-08T00:00:00.000Z",
    },
  });
  const editions = [archived, tracking, paused, current];
  const campingReads = [];
  const page = loadPage(editions, [], campingReads);
  for (const item of [archived, tracking, paused]) {
    await page({ params: Promise.resolve({ slug: item.slug, year: String(item.editionYear) }) });
    assert.deepEqual(campingReads, []);
  }
  await page({
    params: Promise.resolve({ slug: current.slug, year: String(current.editionYear) }),
  });
  assert.deepEqual(campingReads, [current]);
});

test("exact current edition renders reviewed overview and camping without leaking to other states", async () => {
  const overview = {
    checkedOn: "2026-11-28",
    sources: ["https://example.test/about"],
    summary: { en: "Reviewed overview", de: "Geprüfter Überblick", ru: "Проверенное описание" },
  };
  const camping = [
    {
      field: "facilities",
      description: { en: "Reviewed showers", de: "Geprüfte Duschen", ru: "Проверенные душевые" },
      sourceUrl: "https://example.test/camping",
      checkedOn: "2026-11-28",
    },
  ];
  const current = makeEdition({ recordState: "current" });
  const paused = makeEdition({
    slug: "synthetic-paused",
    recordState: "current",
    editionLifecycle: {
      festivalSlug: "synthetic-paused",
      editionYear: 2027,
      lifecycle: "hiatus",
      announcedReturnYear: null,
      alternativeEvent: null,
      sourceUrl: "https://example.test/",
      observedAt: "2026-10-08T00:00:00.000Z",
      approvedAt: "2026-10-08T00:00:00.000Z",
    },
  });
  const excluded = [
    makeEdition({ recordState: "archived", editionYear: 2026 }),
    makeEdition({ recordState: "tracking", editionYear: 2028 }),
    paused,
  ];
  for (const language of ["en", "de", "ru"]) {
    const reads = [],
      campingReads = [];
    const page = loadPage([current, ...excluded], [], campingReads, { overview, camping, reads });
    for (const item of [current, ...excluded]) {
      const body = await page({
        params: Promise.resolve({ slug: item.slug, year: String(item.editionYear) }),
      });
      const html = renderToStaticMarkup(
        createElement(
          LanguageProvider,
          { initialLanguage: language },
          createElement(LocalPlannerProvider, null, body),
        ),
      );
      if (item === current) {
        assert.ok(html.includes(overview.summary[language]));
        assert.ok(html.includes(camping[0].description[language]));
        assert.ok(html.includes('href="https://example.test/about" rel="noreferrer"'));
        assert.match(html, /datetime="2026-11-28"/i);
      } else {
        assert.ok(!html.includes(overview.summary[language]));
        assert.ok(!html.includes(camping[0].description[language]));
      }
    }
    assert.deepEqual(reads, [current]);
    assert.deepEqual(campingReads, [current]);
  }
});

test("bare tracking metadata agrees with sitemap publication", async () => {
  for (const reviewed of [false, true]) {
    const item = makeEdition({ provenance: reviewed ? [{ field: "edition" }] : [] });
    const route = loadPage([item]);
    const meta = await route.generateMetadata({
      params: Promise.resolve({ slug: item.slug, year: String(item.editionYear) }),
    });
    if (!reviewed) assert.deepEqual(meta, {});
    else {
      assert.equal(meta.title, "Synthetic Fest 2027");
      assert.deepEqual(meta.alternates, { canonical: "/festivals/synthetic-fest/2027/" });
    }
  }
});

test("unpublished archives have neither route body nor metadata before any downstream reads", async () => {
  for (const provenance of [[], [{ field: "edition" }]]) {
    const item = makeEdition({ recordState: "archived", snapshotAt: undefined, provenance });
    assert.deepEqual(publicSeasonEditions([item]), []);
    const page = loadPage([item], [], [], { denyReads: true });
    const props = { params: Promise.resolve({ slug: item.slug, year: String(item.editionYear) }) };
    await assert.rejects(page(props), /NEXT_NOT_FOUND/);
    assert.deepEqual(await page.generateMetadata(props), {});
  }
});

test("published archives keep their route body and metadata", async () => {
  const item = makeEdition({ recordState: "archived" });
  const before = structuredClone(item);
  const page = loadPage([item]);
  const props = { params: Promise.resolve({ slug: item.slug, year: String(item.editionYear) }) };
  assert.ok(await page(props));
  const meta = await page.generateMetadata(props);
  assert.deepEqual(meta.alternates, { canonical: "/festivals/synthetic-fest/2027/" });
  assert.deepEqual(item, before);
});

test("unreviewed tracking routes fail closed before downstream readers", async () => {
  const item = makeEdition({ provenance: [] });
  const page = loadPage([item], [], [], { denyReads: true });
  const props = { params: Promise.resolve({ slug: item.slug, year: String(item.editionYear) }) };
  await assert.rejects(page(props), /NEXT_NOT_FOUND/);
  assert.deepEqual(await page.generateMetadata(props), {});
});

test("ticket notifications land on exact editions with ordinary ticket actions and truthful states", async () => {
  for (const status of [
    "available",
    "low",
    "sold_out",
    "not_on_sale",
    "sales_ended",
    "unknown",
    "free",
  ]) {
    const item = makeEdition({
      recordState: "current",
      ticketStatus: status,
      ticketsUrl: "https://example.test/tickets",
    });
    const before = structuredClone(item);
    const presentation = ticketPresentation(item);
    for (const language of ["en", "de", "ru"]) {
      const html = await renderEdition(item, [item], language);
      assert.ok(html.includes(`data-ticket-status="${presentation.status}"`));
      assert.ok(html.includes(`href="${presentation.href}" target="_blank" rel="noreferrer"`));
      assert.ok(html.includes(translate(language, presentation.label)));
    }
    if (["available", "low", "sold_out"].includes(status)) {
      const [event] = notificationEventsForChanges(
        item,
        [
          {
            kind: "ticket_status_changed",
            field: "ticketStatus",
            before: "unknown",
            after: status,
          },
        ],
        "2026-11-28T00:00:00Z",
      );
      assert.equal(new URL(event.url).pathname, `/festivals/${item.slug}/${item.editionYear}/`);
    }
    assert.deepEqual(item, before);
  }
});

test("exact edition ticket controls never invent stock or leak archive/tracking offers", async () => {
  const missing = makeEdition({ recordState: "current", ticketStatus: "available" });
  assert.match(await renderEdition(missing), /data-ticket-status="unknown"/);
  assert.doesNotMatch(await renderEdition(missing), /href="https:\/\/example.test\/tickets"/);
  for (const recordState of ["archived", "tracking"]) {
    const item = makeEdition({
      recordState,
      ticketStatus: "available",
      ticketsUrl: "https://example.test/tickets",
    });
    const html = await renderEdition(item);
    assert.doesNotMatch(html, /data-ticket-status=|href="https:\/\/example.test\/tickets"/);
  }
});

test("exact edition keeps reviewed ticket tiers instead of ordinary stock claims", async () => {
  const item = makeEdition({
    recordState: "current",
    ticketStatus: "available",
    ticketsUrl: "https://example.test/ordinary",
    ticketOffers: {
      editionYear: 2027,
      sourceUrl: "https://example.test/reviewed",
      observedAt: "2026-11-28T00:00:00Z",
      offers: [
        { key: "full", kind: "full_pass", status: "sold_out", price: null, saleDateText: null },
      ],
    },
  });
  const html = await renderEdition(item);
  assert.match(html, /ticketOfferSection/);
  assert.doesNotMatch(
    html,
    /href="https:\/\/example.test\/ordinary"|data-ticket-status="available"/,
  );
  assert.match(html, /href="https:\/\/example.test\/reviewed"/);
});

test("search-led current edition retains planner actions; other seasons do not", async () => {
  for (const language of ["en", "de", "ru"]) {
    const item = makeEdition({ recordState: "current" });
    const html = await renderEdition(item, [item], language);
    assert.match(html, /class="favoriteButton"/);
    assert.ok(
      html.includes(
        `<select aria-label="${translate(language, "attendanceFor", {
          festival: "Synthetic Fest 2027",
        })}"`,
      ),
    );
    assert.match(html, /<option value="going"/);
    assert.match(html, /<option value="maybe"/);
    assert.match(html, /href="\/planner\/?"/);
    assert.ok(html.includes(translate(language, "openPlan")));
    for (const recordState of ["archived", "tracking"]) {
      const other = makeEdition({ recordState });
      const excluded = await renderEdition(other, [other], language);
      assert.doesNotMatch(excluded, /class="favoriteButton"|href="\/planner|value="going"/);
    }
  }
});

test("edition history links each reviewed lineup change to its localized official source", () => {
  const sourceUrl = "https://example.test/2027/lineup-by-day";
  for (const [language, label] of [
    ["en", "Official source for this change"],
    ["de", "Offizielle Quelle dieser Änderung"],
    ["ru", "Официальный источник изменения"],
  ]) {
    const html = renderToStaticMarkup(
      createElement(
        LanguageProvider,
        { initialLanguage: language },
        createElement(EditionHistory, {
          officialUrl: "https://example.test/",
          entries: [
            { publishedAt: "2026-09-30T22:30:00.000Z", categories: ["lineup"], sourceUrl },
            { publishedAt: "2026-09-29T22:30:00.000Z", categories: ["tickets"] },
          ],
        }),
      ),
    );
    assert.match(
      html,
      /><details class="collapsibleSection"><summary><h2 id="edition-history">/,
      "the section starts collapsed and its heading is the control",
    );
    const rows = [...html.matchAll(/<li>(.*?)<\/li>/g)].map((row) => row[1]);
    assert.equal(rows.length, 2);
    assert.ok(rows[0].includes(`href="${sourceUrl}"`));
    assert.ok(rows[0].includes(label));
    assert.match(rows[0], /dateTime="2026-09-30T22:30:00.000Z"/);
    assert.doesNotMatch(rows[1], /<a /);
    assert.match(html, /href="https:\/\/example.test\/"/);
  }
});

test("edition history redacts unrelated and non-public evidence", async () => {
  const officialUrl = "https://festival.example.test/";
  const sourceUrl = officialUrl + "2027/lineup";
  const createdAt = new Date("2026-09-30T22:30:00.000Z");
  const base = {
    source: "ADMIN",
    sourceId: "lineup-days:fixture",
    fields: ["lineupDays"],
    affectedArtistIds: [],
    createdAt,
  };
  const rows = [
    { ...base, evidence: { sourceUrl, editorialNotes: "Internal fixture" } },
    { ...base, source: "INGESTION", evidence: { sourceUrl } },
    { ...base, sourceId: "unrelated:fixture", evidence: { sourceUrl } },
    { ...base, evidence: { sourceUrl: "https://private.example.test/review" } },
    { ...base, evidence: { sourceUrl: sourceUrl + "?token=fixture" } },
    { ...base, evidence: { sourceUrl: sourceUrl + "#internal" } },
    { ...base, evidence: { sourceUrl: "https://editor@festival.example.test/2027/lineup" } },
    { ...base, evidence: { sourceUrl: "http://festival.example.test/2027/lineup" } },
    { ...base, evidence: { sourceUrl: "invalid-url" } },
    { ...base, evidence: null },
  ];
  const database = {
    catalogPublication: {
      findMany: async ({ where }) => {
        assert.equal(where.festivalSlug, "fixture");
        assert.equal(where.editionYear, 2027);
        return rows;
      },
    },
  };
  const redacted = { publishedAt: createdAt.toISOString(), categories: ["lineup"] };
  assert.deepEqual(await readEditionHistory(database, "fixture", 2027, officialUrl), [
    { ...redacted, sourceUrl },
    ...rows.slice(1).map(() => redacted),
  ]);
});

test("current edition renders each provider's own persisted coverage and failed refresh state", async () => {
  const item = makeEdition({ recordState: "current" });
  const spotify = "https://open.spotify.com/playlist/0123456789012345678901";
  const youtube = "https://music.youtube.com/playlist?list=PLsynthetic";
  const recordedAt = "2026-10-08T00:00:00.000Z";
  const youtubeRecordedAt = "2026-10-06T00:00:00.000Z";
  const playlist = {
    spotifyUrl: spotify,
    youtubeMusicUrl: youtube,
    artists: 110,
    tracks: 220,
    updatedAt: recordedAt,
    coverage: {
      spotify: {
        reportedArtists: 110,
        verified: { matchedArtists: 110, eligibleArtists: 110 },
        tracks: 220,
        recordedAt,
      },
      youtubeMusic: {
        reportedArtists: 8,
        verified: { matchedArtists: 8, eligibleArtists: 110 },
        tracks: 16,
        recordedAt: youtubeRecordedAt,
      },
    },
  };
  const editionPlaylists = { [editionKey(item.slug, item.editionYear)]: playlist };
  const calls = [];
  const readFailures = async (slug, year) => {
    calls.push([slug, year]);
    return { youtubeMusic: true };
  };
  for (const [language, matched, failed] of [
    ["en", "Artists matched", "Latest refresh failed"],
    ["de", "Zugeordnete Künstler", "Letzte Aktualisierung fehlgeschlagen"],
    ["ru", "Подобрано артистов", "Последнее обновление не удалось"],
  ]) {
    const html = await renderEdition(item, [item], language, [], {
      editionPlaylists,
      readFailures,
    });
    const links = [
      ...html.matchAll(/<div class="playlistDetails"><a href="([^"]+)"[^>]*>(.*?)<\/div>/g),
    ];
    const spotifyCard = links.find(([, url]) => url === spotify)?.[2] ?? "";
    const youtubeCard = links.find(([, url]) => url === youtube)?.[2] ?? "";
    assert.ok(spotifyCard.includes(matched + ": 110 / 110"));
    assert.ok(youtubeCard.includes(matched + ": 8 / 110"));
    assert.ok(spotifyCard.includes(recordedAt));
    assert.ok(youtubeCard.includes(youtubeRecordedAt));
    assert.ok(!youtubeCard.includes(recordedAt));
    assert.ok(youtubeCard.includes(failed));
    assert.ok(!spotifyCard.includes(failed));
  }
  assert.deepEqual(calls, Array(3).fill([item.slug, item.editionYear]));

  for (const other of [
    makeEdition({ recordState: "archived", editionYear: 2026 }),
    makeEdition({ recordState: "tracking", editionYear: 2028 }),
    {
      ...item,
      editionLifecycle: {
        festivalSlug: item.slug,
        editionYear: item.editionYear,
        lifecycle: "hiatus",
        announcedReturnYear: 2028,
        alternativeEvent: "under_consideration",
        sourceUrl: item.officialUrl,
        observedAt: "2026-10-01T00:00:00.000Z",
        approvedAt: "2026-10-02T00:00:00.000Z",
      },
    },
  ]) {
    const html = await renderEdition(other, [other], "en", [], {
      editionPlaylists,
      readFailures: async () =>
        assert.fail("Inactive edition queried live playlist refresh status"),
    });
    assert.doesNotMatch(html, /open\.spotify\.com|music\.youtube\.com|Latest refresh failed/);
  }

  const override = "https://open.spotify.com/playlist/1234567890123456789012";
  const reviewed = { ...item, reviewedPlaylistLinks: { spotify: override } };
  const html = await renderEdition(reviewed, [reviewed], "en", [], {
    editionPlaylists,
    readFailures,
  });
  assert.ok(html.includes(override));
  assert.ok(html.includes("Verified coverage unavailable"));
  assert.ok(!html.includes("Artists matched: 110 / 110"));
  assert.ok(!html.includes(spotify));
});

test("current edition with no matching public link or refresh failure renders no playlist cards", async () => {
  const item = makeEdition({ recordState: "current" });
  const html = await renderEdition(item, [item], "en", [], {
    editionPlaylists: {
      [editionKey(item.slug, item.editionYear + 1)]: {
        spotifyUrl: "https://open.spotify.com/playlist/0123456789012345678901",
      },
    },
  });
  assert.doesNotMatch(html, /Spotify|YouTube Music|playlistCoverage/);
  const failed = await renderEdition(item, [item], "en", [], {
    readFailures: async () => ({ spotify: true }),
  });
  assert.match(failed, /Spotify playlist/);
  assert.match(failed, /Latest refresh failed/);
  assert.doesNotMatch(failed, /YouTube Music|open\.spotify\.com/);
});

test("archived edition keeps the playlists of its own year without live refresh or announcement state", async () => {
  const recordedAt = "2026-08-01T00:00:00.000Z";
  const coverage = {
    reportedArtists: 7,
    verified: { matchedArtists: 7, eligibleArtists: 9 },
    tracks: 14,
    recordedAt,
  };
  const stored = (digit) => ({
    spotifyUrl: `https://open.spotify.com/playlist/${digit.repeat(22)}`,
    youtubeMusicUrl: `https://music.youtube.com/playlist?list=PLsynthetic${digit}`,
    artists: 7,
    tracks: 14,
    updatedAt: recordedAt,
    coverage: { spotify: coverage, youtubeMusic: coverage },
  });
  const current = makeEdition({ recordState: "current", lineup: ["Next Act"] });
  const archived = makeEdition({
    recordState: "archived",
    editionYear: 2026,
    lineup: ["Sample Artist"],
  });
  const tracking = makeEdition({ editionYear: 2028 });
  const editions = [archived, current, tracking];
  const editionPlaylists = Object.fromEntries(
    editions.map(({ slug, editionYear }, index) => [
      editionKey(slug, editionYear),
      stored(String(index + 1)),
    ]),
  );
  const options = {
    editionPlaylists,
    readFailures: async () => assert.fail("The refresh state belongs to the current edition"),
  };
  const providerLinks = (html) =>
    [...html.matchAll(/<a href="(https:\/\/(?:open\.spotify|music\.youtube)\.com\/[^"]+)"/g)].map(
      ([, url]) => url,
    );
  const { spotifyUrl, youtubeMusicUrl } = stored("1");
  for (const [language, matched, announced, failed] of [
    ["en", "Artists matched: 7 / 9", "Artists currently announced", "Latest refresh failed"],
    [
      "de",
      "Zugeordnete Künstler: 7 / 9",
      "Derzeit angekündigte Künstler",
      "Letzte Aktualisierung fehlgeschlagen",
    ],
    [
      "ru",
      "Подобрано артистов: 7 / 9",
      "Сейчас объявлено артистов",
      "Последнее обновление не удалось",
    ],
  ]) {
    const html = await renderEdition(archived, editions, language, [], options);
    assert.deepEqual(providerLinks(html), [spotifyUrl, youtubeMusicUrl]);
    assert.equal(html.split(matched).length, 3);
    assert.equal(html.split(`<time dateTime="${recordedAt}">`).length, 3);
    for (const text of [announced, failed, translate(language, "playlistTooFewSongs")])
      assert.ok(!html.includes(text), text);
  }
  assert.deepEqual(providerLinks(await renderEdition(tracking, editions, "en", [], options)), []);

  const override = `https://open.spotify.com/playlist/${"9".repeat(22)}`;
  const reviewed = { ...archived, reviewedPlaylistLinks: { spotify: override } };
  const html = await renderEdition(reviewed, [reviewed, current], "en", [], options);
  assert.deepEqual(providerLinks(html), [override, youtubeMusicUrl]);
  assert.equal(html.split("Artists matched: 7 / 9").length, 2);
});

test("exact-edition route emits its own metadata and factual schema, not the series URL", async () => {
  const item = makeEdition({
    recordState: "current",
    startDate: "2027-07-07",
    lineup: ["Sample Artist"],
  });
  const page = loadPage([item]);
  const meta = await page.generateMetadata({
    params: Promise.resolve({ slug: item.slug, year: "2027" }),
  });
  assert.match(meta.description, /Synthetic Fest 2027.*Announced acts: Sample Artist/);
  const html = await renderEdition(item);
  const raw = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1];
  assert.ok(raw, "Exact edition must expose MusicEvent, not just the series page");
  const event = JSON.parse(raw);
  assert.equal(event.url, "https://loudweekend.eu/festivals/synthetic-fest/2027/");
  assert.deepEqual(event.performer, [{ "@type": "MusicGroup", name: "Sample Artist" }]);
  assert.equal(event.startDate, "2027-07-07");
  assert.equal(event.offers, undefined);
});

test("undated dossiers retain their visible content without emitting MusicEvent", async () => {
  const item = makeEdition({ recordState: "current", lineup: ["Sample Artist"] });
  for (const language of ["en", "de", "ru"]) {
    const html = await renderEdition(item, [item], language);
    assert.match(html, /Synthetic Fest/);
    assert.match(html, /Sample Artist/);
    assert.doesNotMatch(html, /MusicEvent/);
  }
});
