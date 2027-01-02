import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { festival } from "./support/catalog.ts";

// Load the page with a saved plan: the browser store is not available on the server.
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

const edition = (slug, editionYear, startDate, endDate) => ({
  ...festival,
  slug,
  editionYear,
  startDate,
  endDate,
});
const festivals = [
  edition("summer", 2028, "2028-06-10", "2028-06-12"),
  edition("weekender", 2027, "2028-06-11", "2028-06-13"),
  edition("dates-pending", 2028),
  edition("year-pending"),
];

for (const language of ["en", "de", "ru"]) {
  test(`plan links use the persisted year of the edition, not the year of its dates (${language})`, () => {
    const html = renderToStaticMarkup(
      h(LanguageProvider, { initialLanguage: language }, h(PlannerPage, { festivals, years: [] })),
    );
    const links = [...html.matchAll(/href="(\/festivals\/[^"]+)"/g)].map(([, href]) =>
      href.replace(/\/$/, ""),
    );
    assert.deepEqual(links, [
      "/festivals/weekender/2027",
      "/festivals/summer/2028",
      "/festivals/dates-pending/2028",
      "/festivals/year-pending",
    ]);
  });
}
