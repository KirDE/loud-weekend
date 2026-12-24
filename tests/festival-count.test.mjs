import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { FestivalExplorer } from "../components/FestivalExplorer.tsx";
import { HomeContent } from "../components/HomeContent.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { ArchiveContent, EditionYearContent } from "../components/PublicCatalogPages.tsx";
import { StageTimetable } from "../components/StageTimetable.tsx";
import { artist, catalogSeed, festival } from "./support/catalog.ts";

const phrases = {
  en: {
    0: "0 festivals",
    1: "1 festival",
    2: "2 festivals",
    21: "21 festivals",
    74: "74 festivals",
  },
  de: {
    0: "0 Festivals",
    1: "1 Festival",
    2: "2 Festivals",
    21: "21 Festivals",
    74: "74 Festivals",
  },
  ru: {
    0: "0 фестивалей",
    1: "1 фестиваль",
    2: "2 фестиваля",
    5: "5 фестивалей",
    11: "11 фестивалей",
    21: "21 фестиваль",
    74: "74 фестиваля",
  },
};

const render = (language, element) =>
  renderToStaticMarkup(
    h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, element)),
  );

function renderedCounts(language, count) {
  const festivals = Array.from({ length: count }, (_, index) => ({
    ...festival,
    slug: `counted-${index}`,
  }));
  const html = render(language, h(HomeContent, { festivals, years: [2027], freshness: {} }));
  return ["heroStats", "resultMeta"].map((name) =>
    html.match(new RegExp(`class="${name}"[^>]*><span>(.*?)</span>`))[1].replace(/<[^>]+>/g, ""),
  );
}

for (const [language, expected] of Object.entries(phrases)) {
  test(`hero and results name the festival count grammatically in ${language}`, () => {
    for (const [count, phrase] of Object.entries(expected)) {
      // Only the first batch of 48 cards is shown until the visitor asks for more.
      const results = Number(count) > 48 ? `48 / ${phrase}` : phrase;
      assert.deepEqual(renderedCounts(language, Number(count)), [phrase, results]);
    }
  });
}

const list = (count, item) => Array.from({ length: count }, (_, index) => item(index));
const acts = (count) => ({ headliners: [], lineup: list(count, (index) => `Act ${index}`) });
const [archived, current] = catalogSeed.editions;
const places = {
  "artist page": {
    element: (count) =>
      h(ArtistDetail, {
        artist,
        legacySlugs: {},
        appearances: list(count, (index) => ({ ...festival, slug: `counted-${index}` })),
      }),
    pattern: /class="artistHero".*?<p>(.*?)<\/p>/,
    en: {
      1: "1 European festival announced for 2027",
      2: "2 European festivals announced for 2027",
    },
    de: {
      1: "1 europäisches Festival für 2027 angekündigt",
      2: "2 europäische Festivals für 2027 angekündigt",
    },
    ru: {
      1: "Объявлено на 2027 год: 1 европейский фестиваль",
      2: "Объявлено на 2027 год: 2 европейских фестиваля",
      5: "Объявлено на 2027 год: 5 европейских фестивалей",
      11: "Объявлено на 2027 год: 11 европейских фестивалей",
      21: "Объявлено на 2027 год: 21 европейский фестиваль",
      22: "Объявлено на 2027 год: 22 европейских фестиваля",
    },
  },
  "festival card": {
    element: (count) => h(FestivalExplorer, { festivals: [{ ...festival, ...acts(count) }] }),
    pattern: /class="cardFoot"><span>(.*?)<\/span>/,
    en: { 1: "1 announced act", 2: "2 announced acts" },
    de: { 1: "1 angekündigter Act", 2: "2 angekündigte Acts" },
    ru: {
      1: "объявлен 1 участник",
      2: "объявлено 2 участника",
      5: "объявлено 5 участников",
      11: "объявлено 11 участников",
      21: "объявлен 21 участник",
      22: "объявлено 22 участника",
    },
  },
  "home header countries": {
    element: (count) =>
      h(HomeContent, {
        festivals: list(count, (index) => ({
          ...festival,
          slug: `counted-${index}`,
          countryCode: `A${String.fromCharCode(65 + index)}`,
        })),
        years: [2027],
        freshness: {},
      }),
    pattern: /class="heroStats">(?:<span>.*?<\/span>){2}<span>(.*?)<\/span>/,
    en: { 1: "1 country", 2: "2 countries" },
    de: { 1: "1 Land", 2: "2 Länder" },
    ru: {
      1: "1 страна",
      2: "2 страны",
      5: "5 стран",
      11: "11 стран",
      21: "21 страна",
      22: "22 страны",
    },
  },
  "archive row": {
    element: (count) =>
      h(ArchiveContent, { archived: [{ ...archived, ...acts(count) }], future: [], years: [2026] }),
    pattern: /<article.*? · ([^<]*)<\/span>/,
    en: { 1: "1 archived artist", 2: "2 archived artists" },
    de: { 1: "1 archivierter Künstler", 2: "2 archivierte Künstler" },
    ru: { 1: "Артистов в архиве: 1", 2: "Артистов в архиве: 2" },
  },
  "season row": {
    element: (count) =>
      h(EditionYearContent, { year: 2027, items: [{ ...current, ...acts(count) }], years: [2027] }),
    pattern: /<article.*? · ([^<]*)<\/span>/,
    en: { 1: "1 artist recorded", 2: "2 artists recorded" },
    de: { 1: "1 erfasster Künstler", 2: "2 erfasste Künstler" },
    ru: { 1: "Артистов в записи: 1", 2: "Артистов в записи: 2" },
  },
  "season summary": {
    element: (count) =>
      h(EditionYearContent, {
        year: 2027,
        items: list(count, (index) => ({ ...current, slug: `counted-${index}` })),
        years: [2027],
      }),
    pattern: /<\/h1><p>([^.]*)\./,
    en: { 1: "1 provenance-aware record", 2: "2 provenance-aware records" },
    de: { 1: "1 Ausgabe mit Quellenangaben", 2: "2 Ausgaben mit Quellenangaben" },
    ru: { 1: "Записей с указанием источников: 1", 2: "Записей с указанием источников: 2" },
  },
  timetable: {
    element: (count) =>
      h(StageTimetable, {
        entries: list(count, (index) => ({
          artist: `Act ${index}`,
          date: "2027-06-10",
          start: `${10 + index}:00`,
          stage: "Main stage",
          timeZone: "Europe/Berlin",
          status: "scheduled",
          sourceUrl: festival.officialUrl,
          observedAt: "2027-06-01T10:00:00Z",
        })),
      }),
    pattern: /class="timetableHeader">.*?<span>(.*?) · /,
    en: { 1: "1 verified performance", 2: "2 verified performances" },
    de: { 1: "1 bestätigter Auftritt", 2: "2 bestätigte Auftritte" },
    ru: { 1: "Подтверждённых выступлений: 1", 2: "Подтверждённых выступлений: 2" },
  },
};

for (const [place, { element, pattern, ...languages }] of Object.entries(places)) {
  for (const [language, expected] of Object.entries(languages)) {
    test(`${place} uses the word form of its count in ${language}`, () => {
      const rendered = Object.keys(expected).map((count) => [
        count,
        render(language, element(Number(count)))
          .match(pattern)[1]
          .replace(/<[^>]+>/g, ""),
      ]);
      assert.deepEqual(Object.fromEntries(rendered), expected);
    });
  }
}

for (const [language, name] of Object.entries({ en: "Countries", de: "Länder", ru: "Страны" })) {
  test(`the country filter has its own name in ${language}`, () => {
    const html = render(language, h(FestivalExplorer, { festivals: [festival] }));
    assert.equal(html.match(/<select aria-label="([^"]*)"/)[1], name);
  });
}
