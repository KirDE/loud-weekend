import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { artist, festival } from "./support/catalog.ts";

const past = [
  { ...festival, editionYear: 2024, startDate: undefined },
  { ...festival, editionYear: 2025, startDate: "2025-06-12" },
  { ...festival, editionYear: 2026, startDate: "2026-06-11" },
];

/** The labelled lists of the page with the addresses of their festivals. */
function sections(language, props) {
  const detail = h(ArtistDetail, { artist, legacySlugs: {}, ...props });
  const html = renderToStaticMarkup(
    h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, detail)),
  );
  return [
    ...html.matchAll(/<section class="appearances" aria-label="([^"]*)">(.*?)<\/section>/gs),
  ].map(([, label, list]) => [label, [...list.matchAll(/href="([^"]*)"/g)].map(([, to]) => to)]);
}

for (const [language, current, finished] of [
  ["en", "2027 APPEARANCES", "PAST APPEARANCES"],
  ["de", "AUFTRITTE 2027", "FRÜHERE AUFTRITTE"],
  ["ru", "ВЫСТУПЛЕНИЯ В 2027", "ПРОШЕДШИЕ ВЫСТУПЛЕНИЯ"],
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
    assert.deepEqual(sections(language, { appearances: [], pastAppearances: past }), [pastSection]);
    assert.deepEqual(sections(language, { appearances: [festival], pastAppearances: [] }), [
      currentSection,
    ]);
  });
}
