import assert from "node:assert/strict";
import test from "node:test";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalExplorer } from "../components/FestivalExplorer.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { defaultDiscoveryPreferences } from "../lib/discovery-preferences.ts";
import { discoveryShareQuery } from "../lib/discovery-share.ts";
import { festival } from "./support/catalog.ts";

const farAway = { latitude: 0, longitude: 0 };
const festivals = [
  { ...festival, slug: "doom", name: "Doom Fest", genres: ["doom metal"] },
  { ...festival, slug: "folk", name: "Folk Fest", genres: ["folk"] },
  { ...festival, slug: "open", name: "Open Fest", genres: [], city: "Town" },
  { ...festival, slug: "far", name: "Far Fest", genres: [], city: "", coordinates: farAway },
];
const unplaced = { ...festival, slug: "unplaced", name: "Unplaced Fest", coordinates: undefined };
const discoveryLineups = {
  artistSlugsByFestival: { doom: ["artist-a"], folk: ["artist-a"], open: ["artist-b"] },
  legacyFavoriteSlugs: {},
};
const matchingArtists = [
  { slug: "artist-a", name: "Artist A" },
  { slug: "artist-b", name: "Artist B" },
];

/** Opens a shared filter link and returns the listed cards and every notice above them. */
function discover(language, filters, items = festivals) {
  const query = discoveryShareQuery({ ...defaultDiscoveryPreferences, ...filters });
  const explorer = h(FestivalExplorer, { festivals: items, discoveryLineups, matchingArtists });
  const html = renderToStaticMarkup(
    h(
      SearchParamsContext.Provider,
      { value: new URLSearchParams(query) },
      h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, explorer)),
    ),
  );
  const notices = html.matchAll(
    /<details class="mapTextList"><summary>(.*?)<\/summary>(.*?)<\/details>/gs,
  );
  return {
    cards: [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map(([, name]) => name),
    notices: [...notices].map(([, summary, list]) => [
      summary,
      ...[...list.matchAll(/<li><a href="(.*?)">(.*?)<\/a>(.*?)<\/li>/g)].map(
        ([, href, name, city]) => `${href.replace(/\/$/, "")} ${name}${city}`,
      ),
    ]),
  };
}

const open = "/festivals/open Open Fest · Town";
const far = "/festivals/far Far Fest";
const genre = "doom metal";
const summaries = {
  en: "Festivals omitted because their genre is unknown: 2.",
  de: "Festivals mit unbekanntem Genre ausgeblendet: 2.",
  ru: "Не показаны фестивали, жанр которых неизвестен: 2.",
};
const oneOmitted = "Festivals omitted because their genre is unknown: 1.";

for (const [language, summary] of Object.entries(summaries)) {
  test(`a genre filter names the festivals without a known genre (${language})`, () => {
    // Folk Fest has another known genre, so the notice does not name it.
    const result = discover(language, { genre });
    assert.deepEqual(result, { cards: ["Doom Fest"], notices: [[summary, open, far]] });
  });
}

test("the notice names only festivals that match the other filters", () => {
  const onlyOpen = [[oneOmitted, open]];
  for (const [filters, cards, notices] of [
    [{ query: "Open" }, [], onlyOpen],
    [{ artistSelection: ["artist-b"] }, [], onlyOpen],
    [{ maxDistance: "500" }, ["Doom Fest"], onlyOpen],
    [{ query: "Doom" }, ["Doom Fest"], []],
    [{ artistSelection: ["artist-a"] }, ["Doom Fest"], []],
  ])
    assert.deepEqual(discover("en", { ...filters, genre }), { cards, notices });
});

test("without a genre filter there is no notice", () => {
  const { cards, notices } = discover("en", {});
  assert.deepEqual(cards.toSorted(), ["Doom Fest", "Far Fest", "Folk Fest", "Open Fest"]);
  assert.deepEqual(notices, []);
});

test("a distance limit does not hide a festival without a genre and a known place", () => {
  const items = [
    { ...unplaced, genres: [] },
    { ...unplaced, slug: "placeless", name: "Placeless Doom", genres: [genre] },
    { ...unplaced, slug: "placeless-folk", name: "Placeless Folk", genres: ["folk"] },
  ];
  assert.deepEqual(discover("en", { genre, maxDistance: "500" }, items), {
    cards: [],
    notices: [
      [oneOmitted, "/festivals/unplaced Unplaced Fest · Sample City"],
      [
        "Festivals omitted because their distance is unknown: 1.",
        "/festivals/placeless Placeless Doom · Sample City",
      ],
    ],
  });
});
