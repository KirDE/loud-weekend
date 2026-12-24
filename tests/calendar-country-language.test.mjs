import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { catalogSeed, festival as fixture } from "./support/catalog.ts";

// Load the pages with a saved plan: the browser store is not available on the server.
const require = createRequire(import.meta.url);
const plannerModule = require("../components/LocalPlanner.tsx");
require.cache[require.resolve("../components/LocalPlanner.tsx")].exports = {
  ...plannerModule,
  useLocalPlanner: () => ({
    ...plannerModule.emptyPlannerState,
    ready: true,
    editionAttendance: () => "going",
  }),
};
const { LanguageProvider } = require("../components/LanguageProvider.tsx");
const { PlannerPage } = require("../components/PlannerPage.tsx");
const { PlanningTools } = require("../components/PlanningTools.tsx");
const { FestivalEditionContent } = require("../components/PublicCatalogPages.tsx");
const { SeasonCalendar } = require("../components/SeasonPlan.tsx");
const { calendarFile, calendarUrls } = require("../lib/planning.ts");

const lineups = { artistSlugsByFestival: {}, legacyFavoriteSlugs: {} };
const festival = { ...fixture, country: "Germany", countryCode: "DE" };
const edition = {
  ...catalogSeed.editions[1],
  ...festival,
  provenance: [{ field: "dates", url: festival.officialUrl, note: "", checkedAt: "2026-11-01" }],
};
const pages = [
  // The planner contains the plan, the personal calendar and the festival calendar.
  [3, h(PlannerPage, { festivals: [festival], years: [], catalogueArtists: [], lineups })],
  [2, h(PlanningTools, { item: festival, festivals: [] })],
  [1, h(FestivalEditionContent, { item: edition })],
  [1, h(SeasonCalendar, { year: 2027, items: [edition] })],
];
const location = (ics) => ics.match(/^LOCATION:(.*)\r$/m)[1];

for (const [language, country] of [
  ["en", "Germany"],
  ["de", "Deutschland"],
  ["ru", "Германия"],
]) {
  test(`calendar downloads and links name the country in the page language (${language})`, () => {
    for (const [count, page] of pages) {
      const html = renderToStaticMarkup(
        h(
          LanguageProvider,
          { initialLanguage: language },
          h(plannerModule.LocalPlannerProvider, null, page),
        ),
      );
      const files = [...html.matchAll(/href="data:text\/calendar;charset=utf-8,([^"]+)"/g)];
      assert.deepEqual(
        files.map(([, ics]) => location(decodeURIComponent(ics))),
        Array(count).fill(`Sample City\\, ${country}`),
      );
    }
    const google = new URL(calendarUrls(festival, language).google);
    assert.equal(google.searchParams.get("location"), `Sample City, ${country}`);
  });
}

test("the stored country stays without a page language or a known country code", () => {
  assert.equal(location(calendarFile([festival])), "Sample City\\, Germany");
  for (const countryCode of [undefined, "", "XX"]) {
    const item = { ...festival, countryCode };
    assert.equal(location(calendarFile([item], "de")), "Sample City\\, Germany");
    assert.match(calendarUrls(item, "de").google, /location=Sample\+City%2C\+Germany$/);
  }
});
