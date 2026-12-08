import { ROCK_WERCHTER_TERMS as terms } from "../../lib/ingestion/adapters/edition-organizer.ts";

const { origin, pathname: termsPath } = new URL(terms);
export const organizerTermsUrl = terms;
export const organizerFixtureName = "Sample Festivals SA/NV";
export const organizerFixtureBinding = {
  version: 1,
  bindingId: "organizer-terms-fixture",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: termsPath,
  documentPaths: [termsPath],
};
export const organizerFixtureRecipe = {
  version: 1,
  recipeId: "organizer-terms-fixture",
  revision: 1,
  steps: [
    {
      id: "terms",
      access: { kind: "entry" },
      format: "html",
      edition: {
        kind: "html",
        selector: "head > title",
        yearAffixes: { before: "Conditions of sale | Rock Werchter ", after: "" },
      },
      fields: { organizerName: { kind: "html", selector: ".row__inner > div > p" } },
      organizerInterval: {
        selector: "body > header > .header__content > time",
        dayCount: 4,
        nameDefinition: {
          prefix: "ORGANISER refers to",
          separator: "-",
          containerAttribute: "data-cb-wysiwyg",
          mainHeading: "Conditions of sale",
          sectionHeading: { tag: "h3", text: "1. Preamble" },
        },
      },
    },
  ],
};

/** Reduced terms DOM with the real header path and a plain, labelled organizer paragraph. */
export function organizerTermsHtml(interval = "1-2-3-4 July 2027", name = organizerFixtureName) {
  return (
    "<!doctype html><html><head><title>Conditions of sale | Rock Werchter 2027</title>" +
    `<link rel="canonical" href="${terms}"></head><body>` +
    `<header><div class="header__content"><time>${interval}</time></div></header>` +
    '<main><h1>Conditions of sale</h1><div class="page__wrapper"><div><div class="row">' +
    '<div class="row__sizer"><div class="row__inner"><div data-cb-wysiwyg><h3>1. Preamble</h3>' +
    "<p>TICKET DISTRIBUTOR refers to SELLER BELGIUM NV - BRUSSELS.</p>" +
    `<p>ORGANISER refers to ${name} - Example Street - MECHELEN.</p>` +
    "<h3>2. Tickets</h3></div></div></div></div></div></div></main></body></html>"
  );
}
