import { RECIPE_PROGRAM_ENGINE } from "../../lib/ingestion/recipe-program/runner.ts";

export const datedLineupFixtureUrl = "https://www.rockthelakes.ch/artistes-2027/";
export const datedLineupFixtureBinding = {
  version: 1,
  bindingId: "lineup-cards-fixture",
  revision: 1,
  editionYear: 2027,
  origin: "https://www.rockthelakes.ch",
  entryPath: "/artistes-2027/",
  documentPaths: ["/artistes-2027/"],
} as const;
/** A retired draft in its stored key order, which the digest of a card witness covers. */
export const datedLineupFixtureRecipe = {
  version: 1,
  recipeId: "lineup-cards-fixture",
  revision: 1,
  steps: [
    {
      id: "artists",
      access: { kind: "entry" },
      format: "html",
      section: "#tm-main > .uk-section-primary > .uk-container-xlarge",
      edition: {
        kind: "html",
        selector: ".uk-grid-margin > .uk-width-1-1 > div > h1",
        yearAffixes: { before: "Lineup ", after: "" },
      },
      lineupCardInterval: {
        titleAffixes: { before: "Artistes ", after: " | Rock The Lakes" },
        groupSelector: ".uk-container > .uk-grid > .uk-width-1-1 > .uk-margin",
        cardSelector: ".el-item",
        labelSelector: ".uk-padding-small > h3",
        dateSelector: ".uk-padding-small > .el-content > h5",
        daySeparator: "●",
        dayCount: 3,
        reviewPolicy: "additive",
      },
      fields: { lineup: { kind: "html", selector: ".uk-grid > div" } },
    },
  ],
} as const;

/** The program that reads the same cards. Its facts still pass the locators above. */
export function datedLineupProgram(festivalSlug: string, revision = 2) {
  return {
    version: 2,
    recipeId: "lineup-cards-program",
    revision,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `
      function parse(input) {
        const [doc] = input.documents;
        const $ = cheerio.load(doc.body);
        const lineup = $("h3.el-title").toArray().map((node) => $(node).text());
        const days = $("h5").first().text().match(/[0-9]+/g);
        const interval = {
          startDate: "2027-08-" + days[0].padStart(2, "0"),
          endDate: "2027-08-" + days.at(-1).padStart(2, "0"),
        };
        return {
          candidate: {
            schemaVersion: 1, festivalSlug: ${JSON.stringify(festivalSlug)}, sourceUrl: doc.url,
            fetchedAt: doc.observedAt, warnings: [], observedEditionYears: [2027],
            evidence: ["startDate", "endDate", "lineup", "status"].map((field) => ({
              field, sourceUrl: doc.url, observedAt: doc.observedAt,
            })),
            lineup, ...interval, status: "partial",
            artistListMode: "additive", lineupScope: "announcement",
          },
          sourceProof: { document: doc.stepId, interval },
        };
      }
    `,
  };
}

export function datedLineupFixtureHtml(
  cards: readonly { name: string; date?: string }[] = [{ name: "Zebra" }, { name: "Antelope" }],
) {
  return `<!doctype html>
    <html><head><title>Artistes 2027 | Rock The Lakes</title>
      <link rel="canonical" href="${datedLineupFixtureUrl}"></head>
      <body><main id="tm-main">
        <div><ul><li class="el-item"><a href="https://social.example/">Social</a></li></ul></div>
        <div class="uk-section-primary"><div class="uk-container uk-container-xlarge">
          <div class="uk-grid-margin"><div class="uk-width-1-1"><div><h1>Lineup 2027</h1></div></div></div>
          <div class="uk-container uk-grid-margin"><div class="uk-grid"><div class="uk-width-1-1">
            <div class="uk-margin-medium"><h1>Promotion</h1></div>
            <div class="uk-margin"><div class="uk-grid">
              ${cards
                .map(
                  ({ name, date = "20 ● 21 ● 22 August" }) => `
                <div><div class="el-item"><a href="https://artist.example/"></a>
                  <div class="uk-padding-small"><h3 class="el-title">${name}</h3>
                    <div class="el-content"><h5><span>${date}</span></h5></div>
                  </div>
                </div></div>`,
                )
                .join("")}
            </div></div>
          </div></div></div>
        </div></div>
      </main></body>
    </html>`;
}
