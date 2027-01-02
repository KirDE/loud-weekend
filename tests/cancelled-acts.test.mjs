import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "cheerio";

import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { FestivalDetail } from "../components/FestivalDetail.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { FestivalEditionContent } from "../components/PublicCatalogPages.tsx";
import { announcedActs } from "../lib/festival-count.ts";
import { cancelledNames, inBillOrder, isCancelledAct } from "../lib/festival-lineup.ts";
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

const lineupOf = (value) =>
  load(
    render(
      "en",
      h(FestivalDetail, { item: { ...item, ...value }, festivals: [], artistSlugs: {} }),
    ),
  )("#lineup");

test("an act keeps its own billing when a headliner has the same name", () => {
  const lineup = lineupOf({ lineup: ["Second Act", "Sample Artist"], lineupDays: undefined });
  const names = (list) => lineup.find(`${list} li`).toArray().length;
  assert.deepEqual([names(".headlinerGrid"), names(".lineupGrid")], [1, 2]);
});

test("two acts of one name keep their own page and cancellation", () => {
  const twins = [day("Twin Act", "twin-west", false), day("Twin Act", "twin-east", true)];
  const lineup = lineupOf({
    headliners: [],
    lineup: ["Twin Act", "Second Act", "Twin Act"],
    lineupDays: twins,
    namesakes: { "Twin Act": ["twin-east", "twin-west"] },
  });
  const links = lineup.find("li a").toArray();
  assert.deepEqual(
    links.map(({ attribs }) => attribs.href),
    ["/artists/twin-east", "/artists/twin-west"],
  );
  assert.deepEqual(
    lineup
      .find("li")
      .map((_, act) => load(act).text())
      .get(),
    ["Twin Act — Cancelled", "Second Act", "Twin Act"],
  );
  assert.ok(lineup.text().includes(announcedActs("en", 2)));
});

test("a day keeps the order of the bill, also for acts of one name", () => {
  const bill = [
    { name: "Twin Act", slug: "twin-east" },
    { name: "Act without a page" },
    { name: "Twin Act", slug: "twin-west" },
  ];
  const days = [
    day("Unlisted Act", "unlisted", true),
    day("Twin Act", "twin-west", false),
    day("Act without a page", "no-page", false),
    day("Twin Act", "twin-east", false),
  ];
  assert.deepEqual(
    inBillOrder(days, bill).map(({ artistSlug }) => artistSlug),
    ["twin-east", "no-page", "twin-west", "unlisted"],
  );
});

test("the cancelled acts stay on the page when no announced act is left", () => {
  const cancelled = {
    ...day("Sample Artist", "sample-artist", true, ["2027-06-11"]),
    sourceUrl: "https://synthetic.example/cancelled/",
  };
  const empty = { headliners: [], lineup: [], lineupDays: [cancelled] };
  const lineup = lineupOf(empty);
  assert.equal(lineup.find("li").text(), "Sample Artist — Cancelled");
  assert.equal(lineup.find("h3").text(), "Friday, June 11, 2027");
  assert.equal(lineup.find(`a[href="${cancelled.sourceUrl}"]`).length, 1);
  assert.equal(lineup.find("select").length, 0);
  assert.ok(lineup.text().includes(announcedActs("en", 0)));
  assert.equal(lineupOf({ ...empty, lineupDays: undefined }).length, 0);
});

test("a bill with one announced day offers that day", () => {
  const source = { sourceUrl: "https://synthetic.example/days/" };
  const friday = day("Second Act", "second-act", false, ["2027-06-11"]);
  const options = (lineupDays) =>
    lineupOf({ lineupDays }).find('select[aria-label="Show lineup day"] option').toArray();
  const values = options([{ ...friday, ...source }]).map(({ attribs }) => attribs.value);
  assert.deepEqual(values, ["", "2027-06-11"]);
  assert.deepEqual(options(undefined), []);
});

for (const [language, cancelled, count] of [
  ["en", "Cancelled", "1 festival"],
  ["de", "Abgesagt", "1 Festival"],
  ["ru", "Отменено", "1 фестиваль"],
]) {
  test(`festival pages mark a cancelled act in the main line-up in ${language}`, () => {
    const detail = (value) =>
      render(language, h(FestivalDetail, { item: value, festivals: [], artistSlugs: {} }));
    const edition = (value) => render(language, h(FestivalEditionContent, { item: value }));
    for (const html of [detail(item), edition(item)]) {
      assert.ok(html.includes(`>Sample Artist — ${cancelled}<`));
      assert.equal(html.split(cancelled).length, 2);
    }
    assert.ok(detail(item).includes(`<span>${announcedActs(language, 2)}</span>`));

    const withoutDays = { ...item, lineupDays: undefined };
    for (const html of [detail(withoutDays), edition(withoutDays)])
      assert.ok(!html.includes(cancelled));
    assert.ok(detail(withoutDays).includes(`<span>${announcedActs(language, 3)}</span>`));
  });

  test(`the artist page marks a cancelled appearance without counting it in ${language}`, () => {
    const html = render(
      language,
      h(ArtistDetail, {
        artist,
        legacySlugs: {},
        appearances: [
          { ...festival, ticketStatus: "sold_out", cancelled: true },
          { ...festival, slug: "other-fest", name: "Other Fest", cancelled: false },
        ],
        pastAppearances: [{ ...festival, editionYear: 2026, cancelled: true }],
      }),
    );
    const $ = load(html);
    // Only the coming list has a festival that takes place with this act.
    assert.deepEqual(
      $(".lineupHeading > span")
        .toArray()
        .map((element) => $(element).text()),
      [count],
    );
    assert.deepEqual(
      $(".appearances li a")
        .toArray()
        .map((link) => [$(link).attr("href"), $(link).find("strong").text()]),
      [
        ["/festivals/other-fest/2027/", "Other Fest"],
        ["/festivals/synthetic-fest/2027/", `Synthetic Fest — ${cancelled}`],
        ["/festivals/synthetic-fest/2026/", `Synthetic Fest — ${cancelled}`],
      ],
    );
    // The tickets of a festival without this act are not its ticket state.
    assert.equal($(".appearances li b").length, 0);
  });
}
