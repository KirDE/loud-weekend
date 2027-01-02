import assert from "node:assert/strict";
import test from "node:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "cheerio";
import { FestivalDetail } from "../components/FestivalDetail";
import { LanguageProvider } from "../components/LanguageProvider";
import { LocalPlannerProvider } from "../components/LocalPlanner";
import { FestivalEditionContent } from "../components/PublicCatalogPages";
import type { PublicArrivalFact, PublicCampingFact } from "../lib/domain/festival";
import { catalogSeed, festival } from "./support/catalog";

const sourceUrl = "https://festival.example.test/info";
const description = { en: "Fixture", de: "Beispiel", ru: "Пример" };
const arrivalFacts: PublicArrivalFact[] = [
  { kind: "station", description, sourceUrl, checkedOn: "2026-12-01" },
];
const campingFacts: PublicCampingFact[] = [
  { field: "camping", description, sourceUrl, checkedOn: "2026-12-01" },
];
const full = {
  ...festival,
  timetable: [
    {
      date: "2027-06-10",
      stage: "Stage",
      start: "18:00",
      artist: "Sample Artist",
      timeZone: "Europe/Berlin",
      status: "scheduled" as const,
      sourceUrl,
      observedAt: "2026-12-01T00:00:00.000Z",
    },
  ],
  ticketOffers: {
    editionYear: 2027,
    sourceUrl,
    observedAt: "2026-12-01T00:00:00.000Z",
    offers: [],
  },
};
const empty = {
  ...festival,
  city: undefined,
  startDate: undefined,
  endDate: undefined,
  headliners: [],
  lineup: [],
};
const hiatus = {
  ...full,
  editionLifecycle: {
    festivalSlug: festival.slug,
    editionYear: 2027,
    lifecycle: "hiatus" as const,
    announcedReturnYear: null,
    alternativeEvent: null,
    sourceUrl: festival.officialUrl,
    observedAt: "2026-11-23T12:00:00.000Z",
    approvedAt: "2026-11-23T13:00:00.000Z",
  },
};
const copy = {
  en: {
    links: ["Lineup", "Timetable", "Tickets", "Travel", "Camping", "Calendar"],
    dates: "The dates are not confirmed yet. Save the festival and turn on alerts",
    acts: "No acts are listed yet. Save the festival and turn on alerts",
    save: "Save the festival to find it again in your plan.",
  },
  de: {
    links: ["Line-up", "Zeitplan", "Tickets", "Anreise", "Camping", "Kalender"],
    dates: "Die Termine sind noch nicht bestätigt. Speichere das Festival und schalte",
    acts: "Noch sind keine Acts gelistet. Speichere das Festival und schalte",
    save: "Speichere das Festival, um es in deinem Plan wiederzufinden.",
  },
  ru: {
    links: ["Лайнап", "Расписание", "Билеты", "Проезд", "Кемпинг", "Календарь"],
    dates: "Даты пока не подтверждены. Сохраните фестиваль и включите уведомления",
    acts: "Артисты пока не указаны. Сохраните фестиваль и включите уведомления",
    save: "Сохраните фестиваль, чтобы найти его в своём плане.",
  },
};

for (const language of ["en", "de", "ru"] as const) {
  const t = copy[language];
  const render = (page: ReactNode) =>
    load(
      renderToStaticMarkup(
        <LanguageProvider initialLanguage={language}>
          <LocalPlannerProvider>{page}</LocalPlannerProvider>
        </LanguageProvider>,
      ),
    );
  const pages = (item: typeof festival, facts = {}, alertsAvailable = false) => [
    render(
      <FestivalDetail
        item={item}
        festivals={[item]}
        artistSlugs={{}}
        alertsAvailable={alertsAvailable}
        {...facts}
      />,
    ),
    render(
      <FestivalEditionContent
        item={{ ...catalogSeed.editions[1], ...item }}
        alertsAvailable={alertsAvailable}
        {...facts}
      />,
    ),
  ];

  test(`every section has a link, in the order of the page, in ${language}`, () => {
    for (const $ of pages(full, { arrivalFacts, campingFacts })) {
      const links = $(".pageSections a");
      assert.deepEqual(links.map((_, link) => $(link).text()).get(), t.links);
      const targets = links.map((_, link) => $(link).attr("href")!.slice(1)).get();
      const ids = $("[id]")
        .map((_, node) => $(node).attr("id"))
        .get()
        .filter((id) => targets.includes(id));
      assert.deepEqual(ids, targets);
      assert.equal(new Set(ids).size, 6);
    }
  });

  test(`a festival without facts has neither an empty section nor a navigation in ${language}`, () => {
    const [main, edition] = pages(empty);
    // Every open festival can be stored for a trip without a connection.
    assert.equal(main(".festivalLayout h2").parent().attr("class"), "offlineTrip");
    assert.equal(edition(".festivalLayout h2").length, 0);
    for (const $ of [main, edition])
      assert.equal($(".pageSections, #lineup, #timetable, #travel, #calendar").length, 0);
  });

  test(`missing dates, missing acts and a pause have their next step in ${language}`, () => {
    const noDates = { ...festival, startDate: undefined, endDate: undefined };
    const noActs = { ...festival, headliners: [], lineup: [] };
    for (const [item, sentence] of [
      [noDates, t.dates],
      [noActs, t.acts],
    ] as const) {
      for (const $ of pages(item, {}, true))
        assert.ok($(".festivalHeader").text().includes(sentence));
      for (const $ of pages(item)) assert.ok($(".festivalHeader").text().includes(t.save));
    }
    for (const alerts of [true, false])
      for (const $ of pages(hiatus, { arrivalFacts: [], campingFacts: [] }, alerts)) {
        assert.ok($(".festivalHeader").text().includes(t.save));
        assert.equal($('[href^="/notifications"], .primaryButton, #lineup, #timetable').length, 0);
      }
    for (const $ of pages(festival, {}, true))
      assert.ok(!$(".festivalHeader").text().includes(t.save.slice(0, 20)));
  });
}
