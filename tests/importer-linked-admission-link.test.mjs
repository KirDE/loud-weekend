import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseRecipeReplay } from "../lib/ingestion/recipes/replay.ts";

const origin = "https://admission.example.test";
const binding = {
  version: 1,
  bindingId: "linked-admission-link",
  revision: 1,
  origin,
  editionYear: 2027,
  entryPath: "/",
  documentPaths: ["/", "/admission"],
};
const edition = { kind: "html", selector: ".dates", dateRange: "englishMonthDayRange" };
const ordinaryAdmission = {
  kind: "pricedProducts",
  cardSelector: "article",
  productSelector: "h2",
  productLabels: ["Ordinary Admission"],
  productDateSelector: ".when",
  stockSelector: ".stock",
  soldOutText: "Sold Out",
  offerSelector: ".offer",
  priceSelector: "span",
  fullPriceLabels: ["Full Price"],
  buySelector: "a",
  buyText: "Buy",
  currency: "GBP",
  sellerOrigin: "https://seller.example.test",
  sellerPathPrefix: "/event/",
};
const recipe = (section, selector) => ({
  version: 1,
  recipeId: "linked-admission-link",
  revision: 1,
  linkedAdmission: true,
  steps: [
    { id: "home", access: { kind: "entry" }, format: "html", section, edition, fields: {} },
    {
      id: "admission",
      access: { kind: "link", from: "home", selector, targetPath: "/admission" },
      format: "html",
      section: "body",
      edition,
      fields: { ordinaryAdmission },
    },
  ],
});
const dates = '<p class="dates">26-29 Aug 2027</p>';
const link = '<a href="/admission">Tickets</a>';
const admission =
  dates +
  '<article><h2>Ordinary Admission</h2><p class="when">August 2027</p><p class="stock">On sale</p>' +
  '<div class="offer"><span>Full Price</span><span>£120.00</span>' +
  '<a href="https://seller.example.test/event/AB12">Buy</a></div></article>';

function read(section, selector, home) {
  const pages = { "/": home, "/admission": admission };
  const captures = Object.entries(pages).map(([path, body]) => ({
    url: origin + path,
    format: "html",
    observedAt: "2026-12-09T15:15:00.000Z",
    body,
  }));
  return diagnoseRecipeReplay(binding, recipe(section, selector), captures).observations
    .ordinaryAdmission?.value;
}

test("the admission link is found when its selector starts at the approved section itself", () => {
  const main = `<main>${dates}${link}</main>`;
  assert.equal(read("body", "a", dates + link), "available");
  assert.equal(read("body", "body > a", dates + link), "available");
  assert.equal(read("main", "main > a", main), "available");
  // A link outside the approved section is no evidence, and the section must hold the only match.
  assert.equal(read("main", "a", `<main>${dates}</main>${link}`), undefined);
  assert.equal(read("main", "a", main.replace(link, link + link)), undefined);
});
