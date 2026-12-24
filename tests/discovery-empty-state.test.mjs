import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DiscoveryEmptyState } from "../components/DiscoveryEmptyState.tsx";
import { FestivalLocationMap } from "../components/FestivalLocationMap.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { defaultDiscoveryPreferences } from "../lib/discovery-preferences.ts";
import { festival } from "./support/catalog.ts";

const copy = {
  en: {
    search: "Check the spelling or try another festival, artist or city.",
    filters: "Change or remove an active filter.",
    reversed: "The end date must be on or after the start date.",
    comparison: "Your comparison selections are preserved.",
    removeSearch: "Remove search text",
    clearRange: "Clear date range",
    noCoordinates: "No coordinates for these festivals.",
    named: ["Remove filter “Germany”", "Remove filter “June”", "Remove filter “Artists: 1”"],
  },
  de: {
    search:
      "Prüfe die Schreibweise oder suche nach einem anderen Festival, " +
      "einem anderen Künstler oder einer anderen Stadt.",
    filters: "Ändere oder entferne einen aktiven Filter.",
    reversed: "Das Enddatum darf nicht vor dem Startdatum liegen.",
    comparison: "Deine Vergleichsauswahl bleibt erhalten.",
    removeSearch: "Suchtext entfernen",
    clearRange: "Zeitraum löschen",
    noCoordinates: "Für diese Festivals fehlen Koordinaten.",
    named: [
      "Filter „Deutschland“ entfernen",
      "Filter „Juni“ entfernen",
      "Filter „Künstler: 1“ entfernen",
    ],
  },
  ru: {
    search: "Проверьте написание или поищите другой фестиваль, артиста или город.",
    filters: "Измените или уберите один из активных фильтров.",
    reversed: "Дата окончания не может быть раньше даты начала.",
    comparison: "Выбранные для сравнения фестивали сохранятся.",
    removeSearch: "Убрать текст поиска",
    clearRange: "Очистить период",
    noCoordinates: "Координаты этих фестивалей неизвестны.",
    named: ["Убрать фильтр «Германия»", "Убрать фильтр «июнь»", "Убрать фильтр «Исполнители: 1»"],
  },
};

const everyFilter = {
  ...defaultDiscoveryPreferences,
  country: "DE",
  month: "06",
  genre: "doom metal",
  maxDistance: "1000",
  dateFrom: "2027-06-01",
  dateTo: "2027-06-30",
  maxDays: "3",
  weekendOnly: true,
  announcedOnly: true,
  ticketsOnly: true,
  artistSelection: ["sample-artist"],
};

for (const [language, t] of Object.entries(copy)) {
  const render = (element) =>
    renderToStaticMarkup(createElement(LanguageProvider, { initialLanguage: language }, element));
  const guidance = (filters, { searchMissed = false, comparing = false } = {}) => {
    const html = render(
      createElement(DiscoveryEmptyState, {
        filters: { ...defaultDiscoveryPreferences, ...filters },
        searchMissed,
        comparing,
        onChange() {},
      }),
    );
    return {
      html,
      buttons: [...html.matchAll(/<button[^>]*?(?:aria-label="([^"]*)")?>([^<]*)</g)].map(
        ([, name, text]) => name ?? text,
      ),
    };
  };

  test(`${language}: an unmatched search is the only cause named, even with filters`, () => {
    for (const filters of [{}, everyFilter]) {
      const { html, buttons } = guidance({ ...filters, query: "Nothing" }, { searchMissed: true });
      assert.ok(html.includes(t.search));
      assert.ok(!html.includes(t.filters));
      assert.ok(!html.includes(t.comparison));
      assert.deepEqual(buttons, [t.removeSearch]);
    }
  });

  test(`${language}: reversed dates are an input error, a valid empty range is not`, () => {
    const reversed = guidance(
      { ...everyFilter, query: "Nothing", dateFrom: "2027-08-01" },
      { searchMissed: true },
    );
    assert.ok(reversed.html.includes(t.reversed));
    assert.deepEqual(reversed.buttons, [t.clearRange]);
    const valid = guidance({ dateFrom: "2027-08-01", dateTo: "2027-08-02" });
    assert.ok(!valid.html.includes(t.reversed));
    assert.ok(valid.html.includes(t.filters));
    assert.equal(valid.buttons.length, 2);
  });

  test(`${language}: only existing filters and comparison selections are mentioned`, () => {
    const { html, buttons } = guidance({ ...everyFilter, query: "Synthetic" }, { comparing: true });
    assert.ok(html.includes(t.filters));
    assert.ok(html.includes(t.comparison));
    assert.equal(buttons.length, 12);
    for (const name of [t.removeSearch, ...t.named]) assert.ok(buttons.includes(name), name);
    const none = guidance({ origin: "london", sort: "name", artistMatch: "any" });
    assert.deepEqual(none.buttons, []);
    assert.ok(!none.html.includes(t.filters));
  });

  test(`${language}: the map reports missing coordinates only for listed festivals`, () => {
    const map = (festivals) => render(createElement(FestivalLocationMap, { festivals }));
    assert.ok(!map([]).includes(t.noCoordinates));
    assert.ok(map([{ ...festival, coordinates: undefined }]).includes(t.noCoordinates));
  });
}
