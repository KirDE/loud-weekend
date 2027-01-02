import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import postcss from "postcss";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "cheerio";
import { FestivalDetail } from "../components/FestivalDetail";
import { LanguageProvider, translate } from "../components/LanguageProvider";
import { LocalPlannerProvider } from "../components/LocalPlanner";
import { FestivalEditionContent } from "../components/PublicCatalogPages";
import { catalogSeed, festival } from "./support/catalog";

const acts = {
  headliners: ["blink-182", "KoЯn"],
  lineup: ["MGMT", "CHVRCHES", "Act without a page"],
};
const artistSlugs = { "blink-182": "blink", KoЯn: "korn", MGMT: "mgmt", CHVRCHES: "chvrches" };

for (const language of ["en", "de", "ru"] as const) {
  const pages = (facts: Partial<typeof acts>) => {
    const item = { ...festival, ...acts, ...facts };
    return [
      <FestivalDetail item={item} festivals={[item]} artistSlugs={artistSlugs} />,
      <FestivalEditionContent
        item={{ ...catalogSeed.editions[1], ...item }}
        artistSlugs={artistSlugs}
      />,
    ].map((page) =>
      load(
        renderToStaticMarkup(
          <LanguageProvider initialLanguage={language}>
            <LocalPlannerProvider>{page}</LocalPlannerProvider>
          </LanguageProvider>,
        ),
      ),
    );
  };

  test(`both pages show the billing of the source in ${language}`, () => {
    for (const $ of pages({})) {
      const names = (list: string) =>
        $(`${list} > li`)
          .map((_, act) => $(act).text())
          .get();
      assert.deepEqual(names(".headlinerGrid"), acts.headliners);
      assert.deepEqual(names(".lineupGrid"), acts.lineup);
      assert.equal($(".headlinerGrid").attr("aria-label"), translate(language, "headliners"));
      assert.equal($("#lineup li a").length, 4);
      assert.equal($("#lineup li > span").text(), "Act without a page");
    }
  });

  test(`without headliners in the source no act stands out in ${language}`, () => {
    for (const $ of pages({ headliners: [], lineup: [...acts.headliners, ...acts.lineup] })) {
      assert.equal($(".headlinerGrid").length, 0);
      assert.equal($(".lineupGrid > li").length, 5);
      assert.ok(!$("#lineup").text().includes(translate(language, "headliners")));
    }
  });

  test(`a long bill can be searched and a short one needs no field in ${language}`, () => {
    for (const [count, fields] of [
      [24, 0],
      [25, 1],
    ] as const) {
      const lineup = Array.from({ length: count }, (_, index) => `Act ${index + 1}`);
      for (const $ of pages({ headliners: [], lineup }))
        assert.equal($('#lineup input[type="search"]').length, fields, `${count} acts`);
    }
  });
}

test("no style rule changes the letters of a festival or an act", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const names =
    /headlinerGrid|lineupGrid|savedAct|festivalName|festivalFacts|#lineup|lineupSection/;
  const changed: string[] = [];
  postcss.parse(css).walkDecls("text-transform", ({ parent }) => {
    if (parent?.type === "rule" && names.test((parent as postcss.Rule).selector))
      changed.push((parent as postcss.Rule).selector);
  });
  assert.deepEqual(changed, []);
});
