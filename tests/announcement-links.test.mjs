import assert from "node:assert/strict";
import test from "node:test";
import { load } from "cheerio";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalExplorer } from "../components/FestivalExplorer.tsx";
import { LanguageProvider, translate } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { PlannerPage } from "../components/PlannerPage.tsx";
import { SiteFooter } from "../components/SiteChrome.tsx";
import { withAppRouter } from "./support/app-router.mjs";
import { festival } from "./support/catalog.ts";

const render = (language, element) =>
  load(
    renderToStaticMarkup(
      withAppRouter(
        h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, element)),
      ),
    ),
  );

for (const [language, label] of [
  ["en", "Festival announcements"],
  ["de", "Festivalmeldungen"],
  ["ru", "Новости фестивалей"],
]) {
  test(`the footer and the planner each link the festival announcements (${language})`, () => {
    const planner = h(PlannerPage, {
      festivals: [],
      years: [],
      catalogueArtists: [],
      lineups: { artistSlugsByFestival: {}, legacyFavoriteSlugs: {} },
    });
    for (const element of [h(SiteFooter, { showLegalLinks: false }), planner]) {
      const link = render(language, element)(`a[href^="/announcements"]`);
      assert.equal(link.length, 1);
      assert.equal(link.text(), label);
    }
  });

  test(`a card without acts says so and only offers to open the festival (${language})`, () => {
    const item = { ...festival, headliners: [], lineup: [] };
    const $ = render(language, h(FestivalExplorer, { festivals: [item] }));
    assert.equal($(".festivalCard .artists").text(), translate(language, "noCurrentActs"));
    const links = $(".festivalCard a");
    assert.equal(links.length, 1);
    assert.match(links.attr("href"), new RegExp(`^/festivals/${festival.slug}/?$`));
  });
}
