import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalTravel, festivalMap } from "../components/PlanningTools.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { festival } from "./support/catalog.ts";

const origin = { latitude: 52.1, longitude: 13.2, label: "Chosen origin" };
const item = {
  ...festival,
  venue: {
    name: "Reviewed venue",
    latitude: 51.2,
    longitude: 9.3,
    source: "https://festival.example.test/venue",
    checkedOn: "2026-11-01",
  },
};
const render = (language, extra = {}) => {
  const props = { item, origin, facts: [], ...extra };
  return renderToStaticMarkup(
    h(
      LanguageProvider,
      { initialLanguage: language },
      h(FestivalTravel, { ...props, map: festivalMap(props.item, props.facts) }),
    ),
  );
};
for (const [language, label] of [
  ["en", "Directions from"],
  ["de", "Route ab"],
  ["ru", "Маршрут из"],
]) {
  test(`verified venue directions use the chosen origin only after explicit navigation (${language})`, () => {
    const html = render(language);
    const href = html.match(/href="([^"]*google\.com\/maps\/dir\/[^"]*)"/)?.[1];
    assert.ok(href, "Missing origin-to-venue directions link");
    const url = new URL(href.replaceAll("&amp;", "&"));
    assert.equal(url.searchParams.get("origin"), "52.1,13.2");
    assert.equal(url.searchParams.get("destination"), "51.2,9.3");
    assert.ok(html.includes(`${label} Chosen origin`));
    assert.match(html, /rel="noreferrer"/);
    assert.doesNotMatch(html, /iframe|maps\/embed|road distance/i);
  });
}
test("unknown venue never becomes a city-centre route; reviewed address is allowed", () => {
  assert.doesNotMatch(render("en", { item: festival }), /google\.com\/maps\/dir/);
  const address = {
    kind: "venue",
    description: { en: "Reviewed venue, Main Street 1", de: "", ru: "" },
    sourceUrl: item.venue.source,
    checkedOn: item.venue.checkedOn,
  };
  const html = render("en", { item: festival, facts: [address] });
  assert.ok(html.includes("Reviewed+venue%2C+Main+Street+1"));
  assert.doesNotMatch(render("en", { origin: undefined }), /google\.com\/maps\/dir/);
  assert.doesNotMatch(
    render("en", { origin: { ...origin, latitude: NaN } }),
    /google\.com\/maps\/dir/,
  );
});
