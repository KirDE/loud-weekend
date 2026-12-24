import assert from "node:assert/strict";
import test from "node:test";
import { load } from "cheerio";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { PlannerPage } from "../components/PlannerPage.tsx";
import { alertCatalogue, savedForAlerts } from "../lib/saved-alerts.ts";

function plannerLink(language, alertsAvailable) {
  const planner = h(PlannerPage, {
    festivals: [],
    years: [],
    catalogueArtists: [],
    lineups: { artistSlugsByFestival: {}, legacyFavoriteSlugs: {} },
    alertsAvailable,
  });
  const $ = load(
    renderToStaticMarkup(
      h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, planner)),
    ),
  );
  return $(`a[href^="/${language}/notifications"]`).text();
}

test("the planner links the alerts for saved festivals only while a channel is available", () => {
  assert.equal(plannerLink("en", true), "Alerts for my saved festivals");
  assert.equal(plannerLink("de", true), "Benachrichtigungen zu meinen gespeicherten Festivals");
  assert.equal(plannerLink("ru", true), "Уведомления о моих сохранённых фестивалях");
  assert.equal(plannerLink("en", false), "");
});

test("saved festivals and verified artists can get alerts, other artists are named", () => {
  const catalogue = alertCatalogue({
    festivals: ["saved", "planned", "declined", "other"].map((slug) => ({
      slug,
      name: slug,
      editionYear: 2028,
    })),
    artists: [
      { slug: "verified", name: "Verified", identityState: "linked" },
      { slug: "renamed", name: "Renamed", identityState: "linked" },
      { slug: "ambiguous", name: "Ambiguous", identityState: "ambiguous" },
    ],
    discoveryLineups: { legacyFavoriteSlugs: { "Old name": "renamed" } },
  });
  const attendance = { planned: "maybe", declined: "not-going" };
  const saved = savedForAlerts(
    {
      favoriteFestivals: ["saved", "no-longer-listed"],
      favoriteArtists: [
        "artist:verified",
        "Old name",
        "artist:renamed",
        "artist:ambiguous",
        "artist:gone",
      ],
      editionAttendance: (slug, year) => (year === 2028 ? attendance[slug] : undefined),
    },
    catalogue,
  );
  assert.deepEqual(
    saved.festivals.map(({ id }) => id),
    ["saved", "planned"],
  );
  assert.deepEqual(
    saved.artists.map(({ id }) => id),
    ["verified", "renamed"],
  );
  assert.deepEqual(saved.unverified, ["Ambiguous", "gone"]);
});
