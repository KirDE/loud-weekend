import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalExplorer } from "../components/FestivalExplorer.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { festival } from "./support/catalog.ts";

const countries = { berlin: "DE", cologne: "DE", amsterdam: "NL", london: "GB", prague: "CZ" };
for (const [language, prefix, cities] of [
  ["en", "From", ["Berlin", "Cologne", "Amsterdam", "London", "Prague"]],
  ["de", "Ab", ["Berlin", "Köln", "Amsterdam", "London", "Prag"]],
  ["ru", "От", ["Берлина", "Кёльна", "Амстердама", "Лондона", "Праги"]],
]) {
  test(`preset distance origins are localized (${language})`, () => {
    const html = renderToStaticMarkup(
      h(
        LanguageProvider,
        { initialLanguage: language },
        h(LocalPlannerProvider, null, h(FestivalExplorer, { festivals: [festival] })),
      ),
    );
    // Custom origins take their country name from Intl; presets must read the same.
    const regions = new Intl.DisplayNames([language], { type: "region" });
    assert.deepEqual(
      Object.keys(countries).map(
        (id) => html.match(new RegExp(`<option value="${id}"[^>]*>([^<]*)</option>`))?.[1],
      ),
      Object.values(countries).map(
        (code, index) => `${prefix} ${cities[index]}, ${regions.of(code)}`,
      ),
    );
  });
}
