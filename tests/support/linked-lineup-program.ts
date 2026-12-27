import { RECIPE_PROGRAM_ENGINE } from "../../lib/ingestion/recipe-program/runner.ts";

type Page = { scope: string; heading: string; date: string; continuation: string };

/** A program that reads the artist links of one section, for example under "7 - 10 July 2027". */
export function linkedLineupProgram(festivalSlug: string, page: Page, revision = 1) {
  return {
    version: 2,
    recipeId: "linked-lineup-program",
    revision,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `
      const page = ${JSON.stringify(page)};
      const months = ["January", "February", "March", "April", "May", "June", "July", "August",
        "September", "October", "November", "December"];
      function parse(input) {
        const [doc] = input.documents;
        const $ = cheerio.load(doc.body);
        const scope = $(page.scope);
        const text = (selector) => scope.find(selector).text();
        const [rangeText, first, last, month, year] =
          /([0-9]+)[^0-9]+([0-9]+)[. ]+([A-Z][a-z]+) (20[0-9]{2})/.exec($(page.date).text());
        const iso = (day) => [
          year, String(months.indexOf(month) + 1).padStart(2, "0"), day.padStart(2, "0"),
        ].join("-");
        const startDate = iso(first);
        const endDate = iso(last);
        const items = scope.find("a").toArray().map((node) => {
          const href = $(node).attr("href");
          return { value: $(node).text(), href, url: new URL(href, doc.url).href };
        });
        return {
          candidate: {
            schemaVersion: 1, festivalSlug: ${JSON.stringify(festivalSlug)}, sourceUrl: doc.url,
            fetchedAt: doc.observedAt, warnings: [], observedEditionYears: [Number(year)],
            evidence: ["startDate", "endDate", "lineup"].map((field) => ({
              field, sourceUrl: doc.url, observedAt: doc.observedAt,
            })),
            startDate, endDate, lineup: items.map((item) => item.value),
            artistListMode: "additive", lineupScope: "announcement",
          },
          sourceProof: {
            document: doc.stepId, scope: page.scope,
            heading: { selector: page.heading, text: text(page.heading) },
            continuation: { selector: page.continuation, text: text(page.continuation) },
            interval: {
              selector: page.date, startDate, endDate, cardCount: items.length, rangeText,
            },
            items,
          },
        };
      }
    `,
  };
}
