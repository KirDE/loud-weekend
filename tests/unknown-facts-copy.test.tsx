import assert from "node:assert/strict";
import test from "node:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalComparison } from "../components/FestivalComparison";
import { FestivalDetail } from "../components/FestivalDetail";
import { LanguageProvider } from "../components/LanguageProvider";
import { LocalPlannerProvider } from "../components/LocalPlanner";
import { EditionYearContent } from "../components/PublicCatalogPages";
import { SiteInformation } from "../components/SiteInformation";
import { catalogSeed, festival } from "./support/catalog";

const unknown = { startDate: undefined, endDate: undefined, headliners: [], lineup: [] };
const copy = {
  en: {
    blame:
      /TBA|not yet published|to be announced|dates are announced|\b0 announced|Lineup not published/g,
    dates: "No confirmed dates yet",
    missing:
      "we have not confirmed it yet. Check the official festival website for the latest information",
    calendar: "Calendar export unlocks when the dates are known.",
    noActs: "No current acts listed",
    noLineup: "No lineup listed",
  },
  de: {
    blame: /nicht (?:veröffentlicht|bekannt gegeben)|\b0 angekündigt/g,
    dates: "Termine offen",
    missing:
      "Offene Angaben haben wir noch nicht bestätigt; " +
      "den aktuellen Stand nennt die offizielle Festival-Website",
    calendar: "Der Kalenderexport ist verfügbar, sobald die Termine bekannt sind.",
    noActs: "Derzeit keine Acts gelistet",
    noLineup: "Kein Line-up gelistet",
  },
  ru: {
    blame:
      /(?:ещё|Лайнап) не опубликован|Будет объявлено|после объявления дат|\b0 объявлено|действующих анонсов/g,
    dates: "Даты уточняются",
    missing:
      "Недостающие сведения мы пока не подтвердили; " +
      "актуальная информация — на официальном сайте фестиваля",
    calendar: "Экспорт в календарь появится, когда даты станут известны.",
    noActs: "Артисты не указаны",
    noLineup: "Лайнап не указан",
  },
};

for (const language of ["en", "de", "ru"] as const) {
  const t = copy[language];
  const render = (content: ReactNode) =>
    renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <LocalPlannerProvider>{content}</LocalPlannerProvider>
      </LanguageProvider>,
    );

  test(`missing facts are ours to confirm, not unannounced by the organizer (${language})`, () => {
    const item = { ...festival, ...unknown };
    const detail = render(<FestivalDetail item={item} festivals={[item]} artistSlugs={{}} />);
    const season = render(
      <EditionYearContent
        year={2027}
        items={[{ ...catalogSeed.editions[1], ...unknown }]}
        years={[2027]}
        hasArchive={false}
      />,
    );
    const comparison = render(
      <FestivalComparison
        festivals={[item, { ...item, slug: "future-fest" }]}
        origin={festival.coordinates!}
        originLabel="Sample City"
        favorites={[]}
      />,
    );
    const faq = render(<SiteInformation page="faq" />);
    assert.deepEqual(
      [detail, season, comparison, faq].flatMap((html) => html.match(t.blame) ?? []),
      [],
    );
    for (const html of [detail, season, comparison]) assert.ok(html.includes(t.dates));
    for (const html of [season, faq]) assert.ok(html.includes(t.missing));
    assert.ok(detail.includes(t.calendar));
    for (const html of [detail, season]) assert.ok(html.includes(t.noActs));
    assert.ok(comparison.includes(t.noLineup));
  });
}
