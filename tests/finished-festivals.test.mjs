import assert from "node:assert/strict";
import test from "node:test";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalExplorer } from "../components/FestivalExplorer.tsx";
import { FestivalViews } from "../components/FestivalViews.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { TodayProvider } from "../components/Today.tsx";
import { defaultDiscoveryPreferences } from "../lib/discovery-preferences.ts";
import { discoveryShareQuery } from "../lib/discovery-share.ts";
import { discoverySorts } from "../lib/discovery-sort.ts";
import { festival } from "./support/catalog.ts";

const today = "2027-08-10";
const item = (slug, startDate, endDate, fields) => ({
  ...festival,
  slug,
  name: slug,
  startDate,
  endDate,
  ...fields,
});
// Without the date, this festival is first in every order: earliest, first name, at the origin, most artists.
const finished = item("a-finished", "2027-03-25", "2027-03-28", {
  coordinates: { latitude: 52.52, longitude: 13.405 },
});
const lastDay = item("last-day", "2027-07-30", today);
const upcoming = item("upcoming", "2027-09-20", "2027-09-22");
const undated = item("undated");
const paused = item("paused", "2027-04-01", "2027-04-03", {
  editionLifecycle: {
    festivalSlug: "paused",
    editionYear: 2027,
    lifecycle: "hiatus",
    announcedReturnYear: null,
    alternativeEvent: null,
    sourceUrl: festival.officialUrl,
    observedAt: "2026-11-22T18:56:40.000Z",
    approvedAt: "2026-11-22T19:00:00.000Z",
  },
});
const discoveryLineups = {
  artistSlugsByFestival: {
    [finished.slug]: ["artist-a", "artist-b"],
    [lastDay.slug]: ["artist-a"],
    [upcoming.slug]: ["artist-b"],
  },
  legacyFavoriteSlugs: {},
};
const matchingArtists = [
  { slug: "artist-a", name: "Artist A" },
  { slug: "artist-b", name: "Artist B" },
];

const render = (element, language = "en", query = "", date = today) =>
  renderToStaticMarkup(
    h(
      SearchParamsContext.Provider,
      { value: new URLSearchParams(query) },
      h(
        LanguageProvider,
        { initialLanguage: language },
        h(LocalPlannerProvider, null, h(TodayProvider, { today: date }, element)),
      ),
    ),
  );

function cards(festivals, { language, filters, favorites, date } = {}) {
  const query = discoveryShareQuery({ ...defaultDiscoveryPreferences, ...filters }, favorites);
  const explorer = h(FestivalExplorer, { festivals, discoveryLineups, matchingArtists });
  return [
    ...render(explorer, language, query, date).matchAll(
      /<article class="festivalCard">.*?<div class="date">(.*?)<\/div><h2>(.*?)<\/h2>/gs,
    ),
  ].map(([, date, name]) => [name, date.match(/class="status[^"]*">([^<]*)</)?.[1]]);
}
const names = (...args) => cards(...args).map(([name]) => name);

for (const [language, label] of [
  ["en", "Ended"],
  ["de", "Beendet"],
  ["ru", "Завершён"],
]) {
  test(`finished festivals come last with their own label (${language})`, () => {
    const listed = cards([finished, paused, undated, upcoming, lastDay], { language });
    assert.deepEqual(
      listed.map(([name]) => name),
      ["last-day", "upcoming", "paused", "undated", "a-finished"],
    );
    assert.deepEqual(
      listed.filter(([, status]) => status === label).map(([name]) => name),
      ["a-finished"],
    );
  });
}

test("no order and no artist choice puts a finished festival before the others", () => {
  const festivals = [finished, lastDay, upcoming];
  const favorites = ["artist-a", "artist-b"];
  for (const filters of [
    ...discoverySorts.map((sort) => ({ sort })),
    { artistSelection: favorites, artistMatch: "any" },
  ]) {
    assert.equal(names(festivals, { filters, favorites }).at(-1), "a-finished", filters.sort);
    // The day after its end the list changes, not on the last day.
    assert.equal(names(festivals, { filters, favorites, date: finished.endDate })[0], "a-finished");
  }
});

test("the planner calendar opens in the first month that still has a festival", () => {
  const month = (festivals, date) =>
    render(h(FestivalViews, { festivals }), "en", "", date).match(
      /<strong role="status"[^>]*>([^<]*)</,
    )[1];
  assert.equal(month([finished, upcoming], "2027-03-28"), "March 2027");
  assert.equal(month([finished, paused, upcoming]), "September 2027");
  // The festival began in July, and July is over.
  assert.equal(month([finished, lastDay, upcoming]), "August 2027");
  assert.equal(month([finished, lastDay], "2027-12-01"), "July 2027");
});
