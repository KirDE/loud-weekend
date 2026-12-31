import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "cheerio";
import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { artist, festival } from "./support/catalog.ts";

const past = [
  { ...festival, editionYear: 2024, startDate: undefined },
  { ...festival, editionYear: 2025, startDate: "2025-06-12" },
  { ...festival, editionYear: 2026, startDate: "2026-06-11" },
];

/** The lists of the page by heading, with the addresses of their festivals. */
function sections(language, props) {
  const detail = h(ArtistDetail, { artist, legacySlugs: {}, ...props });
  const html = renderToStaticMarkup(
    h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, detail)),
  );
  const $ = load(html);
  return $(".appearances")
    .toArray()
    .map((section) => [
      $(`#${$(section).attr("aria-labelledby")}`).text(),
      $(section)
        .find("li a")
        .toArray()
        .map((link) => $(link).attr("href")),
    ]);
}

for (const [language, current, finished, neutral] of [
  ["en", "2027 appearances", "Past appearances", "Festival appearances"],
  ["de", "Auftritte 2027", "Frühere Auftritte", "Festivalauftritte"],
  ["ru", "Выступления в 2027 году", "Прошедшие выступления", "Выступления на фестивалях"],
]) {
  test(`past appearances have their own section with the latest first (${language})`, () => {
    const pastSection = [
      finished,
      [2026, 2025, 2024].map((year) => `/festivals/synthetic-fest/${year}/`),
    ];
    const currentSection = [current, ["/festivals/synthetic-fest/2027/"]];
    assert.deepEqual(sections(language, { appearances: [festival], pastAppearances: past }), [
      currentSection,
      pastSection,
    ]);
    assert.deepEqual(sections(language, { appearances: [], pastAppearances: past }), [
      [neutral, []],
      pastSection,
    ]);
    assert.deepEqual(sections(language, { appearances: [festival], pastAppearances: [] }), [
      currentSection,
    ]);
  });
}
