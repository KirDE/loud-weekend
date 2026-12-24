import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnnouncementsTimeline } from "../components/AnnouncementsTimeline.tsx";
import { LanguageProvider, translate } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { ArchiveContent, EditionYearContent } from "../components/PublicCatalogPages.tsx";
import { TripBudget } from "../components/TripBudget.tsx";
import { catalogSeed, festival } from "./support/catalog.ts";

const [archived, current] = catalogSeed.editions;
const render = (locale, element) =>
  renderToStaticMarkup(
    h(LanguageProvider, { initialLanguage: locale }, h(LocalPlannerProvider, null, element)),
  );
/** The text a visitor sees or copies: a line break separates, inline tags do not. */
const text = (html) => html.replaceAll(/<br\s*\/?>/g, "\n").replaceAll(/<[^>]+>/g, "");
const rows = (html, tag) =>
  [...html.matchAll(new RegExp(`<${tag}[ >].*?</${tag}>`, "gs"))].map(([row]) => text(row));
const edition = (name, startDate, overrides = {}) => ({
  ...current,
  slug: name.toLowerCase().replaceAll(" ", "-"),
  name,
  startDate,
  endDate: startDate,
  ...overrides,
});

for (const locale of ["en", "de", "ru"]) {
  test(`season rows follow the calendar, then the name, with undated rows last in ${locale}`, () => {
    const officialUrl = "https://festival.example.test/paused/";
    const items = [
      edition("Zulu Undated"),
      edition("Late Fest", "2027-08-05"),
      edition("Paused Fest", "2027-05-01", {
        officialUrl,
        editionLifecycle: {
          festivalSlug: "paused-fest",
          editionYear: 2027,
          lifecycle: "hiatus",
          announcedReturnYear: null,
          alternativeEvent: null,
          sourceUrl: officialUrl,
          observedAt: "2026-11-22T18:56:40.000Z",
          approvedAt: "2026-11-22T19:00:00.000Z",
        },
      }),
      edition("Zeta Fest", "2027-06-10"),
      edition("Ärger Fest", "2027-06-10"),
      edition("Alpha Undated"),
    ];
    const before = structuredClone(items);
    const season = rows(
      render(locale, h(EditionYearContent, { year: 2027, years: [2027], items })),
      "article",
    );
    assert.deepEqual(
      season.map((row) => row.split(" 2027")[0]),
      ["Ärger Fest", "Zeta Fest", "Late Fest", "Alpha Undated", "Paused Fest", "Zulu Undated"],
    );
    assert.ok(season[4].includes(translate(locale, "editionHiatus")));
    assert.deepEqual(items, before);
  });

  test(`edition and announcement rows separate the name from the date in ${locale}`, () => {
    const [season] = rows(
      render(locale, h(EditionYearContent, { year: 2027, years: [2027], items: [current] })),
      "article",
    );
    const [archive] = rows(
      render(locale, h(ArchiveContent, { archived: [archived], future: [], years: [2026] })),
      "article",
    );
    const [announcement] = rows(
      render(
        locale,
        h(AnnouncementsTimeline, {
          filters: { artist: "", country: "", days: null, page: 1 },
          entries: [
            {
              slug: festival.slug,
              year: 2027,
              name: festival.name,
              officialUrl: festival.officialUrl,
              publishedAt: "2026-12-23T19:18:00.000Z",
              categories: ["dates"],
            },
          ],
          countries: [],
          hasNext: false,
        }),
      ),
      "li",
    );
    assert.match(season, /^Synthetic Fest 2027\n.*2027/);
    assert.match(archive, /^Synthetic Fest 2026\n.*2027/);
    assert.match(announcement, /^Synthetic Fest 2027\n.*2026.* UTC/);
  });

  test(`the trip budget lists festivals by name in ${locale}`, () => {
    const festivals = ["Zeta Fest", "Ärger Fest", "Beta Fest"].map((name) => edition(name));
    assert.deepEqual(rows(render(locale, h(TripBudget, { festivals })), "option"), [
      "—",
      "Ärger Fest 2027",
      "Beta Fest 2027",
      "Zeta Fest 2027",
    ]);
  });
}
