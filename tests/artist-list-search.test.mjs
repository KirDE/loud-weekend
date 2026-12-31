import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { transform } from "esbuild";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { artistDirectory } from "../lib/catalog/browse.ts";
import { uniqueFavoriteSlugs } from "../lib/discovery-sort.ts";

const require = createRequire(import.meta.url);
const artists = [
  { slug: "xmolx-act", name: "Xmolx Act", aliases: [] },
  { slug: "motorhead", name: "Motörhead", aliases: ["Verified Alias"] },
  { slug: "mol", name: "MØL", aliases: [] },
];
const planner = {
  useLocalPlanner: () => ({ ready: true, favoriteArtists: [] }),
  ArtistFavoriteButton: () => null,
  UnsavedPlanNotice: () => null,
};

/** Renders the real page with text already in its search field, without a browser interaction. */
async function searchablePage(name, props) {
  const source = await readFile(new URL(`../components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = await transform(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const modules = {
    "./LocalPlanner": planner,
    "./PlannerHeading": { PlannerHeading: () => null },
  };
  for (const [, id] of code.matchAll(/require\("((?:@|\.)\/[^"]+)"\)/g)) {
    const path = id.replace(/^@\//, "../").replace(/^\.\//, "../components/");
    modules[id] ??= { __esModule: true, ...(await import(require.resolve(path))) };
  }
  return (query) => {
    const react = require("react");
    const useState = (initial) => react.useState(initial === "" ? query : initial);
    const page = { exports: {} };
    new Function("require", "module", code)(
      (id) => (id === "react" ? { ...react, useState } : (modules[id] ?? require(id))),
      page,
    );
    const html = renderToStaticMarkup(
      h(LanguageProvider, { initialLanguage: "en" }, h(page.exports[name], props)),
    );
    return {
      found: [...html.matchAll(/href="\/artists\/([^/"]+)/g)].map(([, slug]) => slug),
      status: html.match(/<p role="status">(.*?)<\/p>/)[1],
    };
  };
}

const pages = {
  FavoriteArtistsPage: {
    props: {
      artists,
      festivals: [],
      lineups: {
        artistSlugsByFestival: {},
        legacyFavoriteSlugs: uniqueFavoriteSlugs(artists, new Set(artists.map(({ slug }) => slug))),
      },
    },
    unsearched: [],
    noMatches: "No matching artists.",
  },
};

for (const [name, { props, unsearched, noMatches }] of Object.entries(pages)) {
  test(`${name} finds artists by plain spelling and by stored alias`, async () => {
    const search = await searchablePage(name, props);
    for (const [query, found] of [
      ["motorhead", ["motorhead"]],
      ["mol", ["mol", "xmolx-act"]],
      ["verified—alias", ["motorhead"]],
      [" ", unsearched],
    ])
      assert.deepEqual(search(query), { found, status: "" }, query);
    assert.deepEqual(search("unrelated"), { found: [], status: noMatches });
  });
}

test("the artist directory finds artists by plain spelling and by stored alias", () => {
  const found = (query) =>
    artistDirectory(artists, {}, { query }, "en").artists.map(({ slug }) => slug);
  assert.deepEqual(found("motorhead"), ["motorhead"]);
  assert.deepEqual(found("mol"), ["mol", "xmolx-act"]);
  assert.deepEqual(found("verified—alias"), ["motorhead"]);
  assert.deepEqual(found(" "), ["mol", "motorhead", "xmolx-act"]);
  assert.deepEqual(found("unrelated"), []);
});
