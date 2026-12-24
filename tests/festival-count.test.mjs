import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HomeContent } from "../components/HomeContent.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { festival } from "./support/catalog.ts";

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

function renderedCounts(language, count) {
  const festivals = Array.from({ length: count }, (_, index) => ({
    ...festival,
    slug: `counted-${index}`,
  }));
  const html = renderToStaticMarkup(
    h(LanguageProvider, {
      initialLanguage: language,
      children: h(LocalPlannerProvider, {
        children: h(HomeContent, { festivals, years: [2027], freshness: {} }),
      }),
    }),
  );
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
