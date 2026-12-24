import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { FestivalDetail } from "../components/FestivalDetail.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { FestivalEditionContent } from "../components/PublicCatalogPages.tsx";
import { cancelledNames, isCancelledAct } from "../lib/festival-lineup.ts";
import { artist, catalogSeed, festival } from "./support/catalog.ts";

const day = (artist, artistSlug, cancelled, dates = []) => ({
  artist,
  artistSlug,
  dates,
  cancelled,
});
const item = {
  ...catalogSeed.editions[1],
  headliners: ["Sample Artist"],
  lineup: ["Second Act", "Twin Act"],
  lineupDays: [
    day("Sample Artist", "sample-artist", true, ["2027-06-11"]),
    day("Second Act", "second-act", false),
    day("Twin Act", "twin-east", true),
    day("Twin Act", "twin-west", false, ["2027-06-12"]),
  ],
};

test("a name is cancelled only when no act of that name plays", () => {
  assert.deepEqual([...cancelledNames(item.lineupDays)], ["Sample Artist"]);
  assert.deepEqual([...cancelledNames(undefined)], []);
  assert.deepEqual(
    ["sample-artist", "second-act", "twin-east", "twin-west", "unlisted"].map((slug) =>
      isCancelledAct(item.lineupDays, slug),
    ),
    [true, false, true, false, false],
  );
  assert.equal(isCancelledAct(undefined, "sample-artist"), false);
});

const render = (language, page) =>
  renderToStaticMarkup(
    h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, page)),
  );

for (const [language, cancelled, announced, sentence] of [
  ["en", "Cancelled", "announced", "1 European festival announced for 2027"],
  ["de", "Abgesagt", "angekündigt", "1 europäisches Festival für 2027 angekündigt"],
  ["ru", "Отменено", "объявлено", "Объявлено на 2027 год: 1 европейский фестиваль"],
]) {
  test(`festival pages mark a cancelled act in the main line-up in ${language}`, () => {
    // The section by day follows the main line-up and has its own mark.
    const mainLineup = (page) => render(language, page).split('id="lineup-days-heading"')[0];
    const detail = (value) =>
      mainLineup(h(FestivalDetail, { item: value, festivals: [], artistSlugs: {} }));
    const edition = (value) => mainLineup(h(FestivalEditionContent, { item: value }));
    for (const html of [detail(item), edition(item)]) {
      assert.ok(html.includes(`>Sample Artist — ${cancelled}<`));
      assert.equal(html.split(cancelled).length, 2);
    }
    assert.ok(detail(item).includes(`<span>2 ${announced}</span>`));

    const withoutDays = { ...item, lineupDays: undefined };
    for (const html of [detail(withoutDays), edition(withoutDays)])
      assert.ok(!html.includes(cancelled));
    assert.ok(detail(withoutDays).includes(`<span>3 ${announced}</span>`));
  });

  test(`the artist page marks a cancelled appearance without counting it in ${language}`, () => {
    const html = render(
      language,
      h(ArtistDetail, {
        artist,
        legacySlugs: {},
        appearances: [
          { ...festival, cancelled: true },
          { ...festival, slug: "other-fest", name: "Other Fest", cancelled: false },
        ],
        pastAppearances: [{ ...festival, editionYear: 2026, cancelled: true }],
      }),
    );
    assert.ok(html.includes(`<p>${sentence}</p>`));
    assert.deepEqual(
      [...html.matchAll(/<strong>([^<]* Fest [^<]*)<\/strong>/g)].map(([, name]) => name),
      [
        "Other Fest 2027",
        `Synthetic Fest 2027 — ${cancelled}`,
        `Synthetic Fest 2026 — ${cancelled}`,
      ],
    );
  });
}
