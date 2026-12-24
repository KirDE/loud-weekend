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

const festivals = [
  { ...festival, slug: "near", name: "Near Fest" },
  { ...festival, slug: "far", name: "Far Fest", coordinates: { latitude: 0, longitude: 0 } },
  { ...festival, slug: "unplaced", name: "Unplaced Fest", city: "Town", coordinates: undefined },
];
const discoveryLineups = {
  artistSlugsByFestival: { near: ["artist-a"], far: ["artist-a"], unplaced: ["artist-b"] },
  legacyFavoriteSlugs: {},
};
const matchingArtists = [
  { slug: "artist-a", name: "Artist A" },
  { slug: "artist-b", name: "Artist B" },
];

/** Opens a shared filter link and returns the listed cards and the text of the distance notice. */
function discover(language, filters) {
  const query = discoveryShareQuery({ ...defaultDiscoveryPreferences, ...filters });
  const explorer = h(FestivalExplorer, { festivals, discoveryLineups, matchingArtists });
  const html = renderToStaticMarkup(
    h(
      SearchParamsContext.Provider,
      { value: new URLSearchParams(query) },
      h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, explorer)),
    ),
  );
  const notice = html.match(/<details class="mapTextList">.*?<\/details>/s)?.[0];
  return {
    cards: [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map(([, name]) => name),
    summary: notice?.match(/<summary>(.*?)<\/summary>/)[1],
    omitted: [...(notice ?? "").matchAll(/<li><a href="(.*?)">(.*?)<\/a>(.*?)<\/li>/g)].map(
      ([, href, name, city]) => [href.replace(/\/$/, ""), name + city],
    ),
  };
}

const summaries = {
  en: "Festivals omitted because their distance is unknown: 1.",
  de: "Festivals mit unbekannter Entfernung ausgeblendet: 1.",
  ru: "Не показаны фестивали, расстояние до которых неизвестно: 1.",
};
const omitted = [["/festivals/unplaced", "Unplaced Fest · Town"]];

for (const [language, summary] of Object.entries(summaries)) {
  test(`a distance limit names the festivals it cannot place (${language})`, () => {
    // Far Fest has a known distance beyond the limit, so the notice does not name it.
    assert.deepEqual(discover(language, { maxDistance: "500" }), {
      cards: ["Near Fest"],
      summary,
      omitted,
    });
  });
}

test("the notice explains an empty list when only an unplaced festival matches", () => {
  for (const filters of [{ query: "Unplaced" }, { artistSelection: ["artist-b"] }]) {
    const result = discover("en", { ...filters, maxDistance: "500" });
    assert.deepEqual(result, { cards: [], summary: summaries.en, omitted });
  }
});

test("a festival is not reported when another filter excludes it or no limit is set", () => {
  for (const filters of [{ query: "Near" }, { artistSelection: ["artist-a"] }]) {
    const result = discover("en", { ...filters, maxDistance: "500" });
    assert.deepEqual(result, { cards: ["Near Fest"], summary: undefined, omitted: [] });
  }
  const unlimited = discover("en", {});
  assert.deepEqual(unlimited.cards.toSorted(), ["Far Fest", "Near Fest", "Unplaced Fest"]);
  assert.equal(unlimited.summary, undefined);
});
