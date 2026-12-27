import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { load } from "cheerio";
import { transform } from "esbuild";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import * as localPlanner from "../components/LocalPlanner.tsx";
import {
  favoriteArtistSlug,
  presentArtistSlugs,
  toggleFavoriteArtist,
} from "../lib/favorite-artists.ts";
import { uniqueFavoriteSlugs } from "../lib/discovery-sort.ts";

test("canonical and unambiguous legacy names share one preference; ambiguous names stay untouched", () => {
  const artists = [
    { slug: "one", name: "Artist One", aliases: ["Old Name", "Shared Name"] },
    { slug: "two", name: "Artist Two", aliases: ["Shared Name"] },
  ];
  const aliases = uniqueFavoriteSlugs(artists, new Set(["one", "two"]));
  assert.equal(favoriteArtistSlug("Old Name", aliases), "one");
  assert.equal(favoriteArtistSlug("Shared Name", aliases), undefined);
  assert.equal(favoriteArtistSlug("constructor", aliases), undefined);
  const favorites = ["artist:one", "Artist One", "Old Name", "Shared Name"];
  assert.deepEqual(toggleFavoriteArtist(favorites, "one", aliases), ["Shared Name"]);
  assert.deepEqual(toggleFavoriteArtist(["Shared Name"], "one", aliases), [
    "Shared Name",
    "artist:one",
  ]);
});

test("a saved filter names a joined record under its present address, and each artist once", () => {
  const joined = { "artist:old": "present", "Old Name": "other" };
  assert.deepEqual(presentArtistSlugs(["old", "present", "one"], joined), ["present", "one"]);
  assert.deepEqual(presentArtistSlugs([], joined), []);
});

test("a favourite of a joined record counts for the artist that it was joined into", () => {
  const slugs = { "artist:old": "one" };
  assert.equal(favoriteArtistSlug("artist:old", slugs), "one");
  assert.deepEqual(toggleFavoriteArtist(["artist:old", "artist:two"], "one", slugs), [
    "artist:two",
  ]);
});

/** Renders a real planner page with these favorites, as after the browser has read the saved plan. */
async function pageWithFavorites(name, favoriteArtists, props) {
  const require = createRequire(import.meta.url);
  const source = await readFile(new URL(`../components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = await transform(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const saved = { ready: true, favoriteArtists };
  const useLocalPlanner = () => ({ ...localPlanner.useLocalPlanner(), ...saved });
  const modules = { "./LocalPlanner": { ...localPlanner, useLocalPlanner } };
  for (const [, id] of code.matchAll(/require\("((?:@|\.)\/[^"]+)"\)/g)) {
    const path = id.replace(/^@\//, "../").replace(/^\.\//, "../components/");
    modules[id] ??= { __esModule: true, ...(await import(require.resolve(path))) };
  }
  const page = { exports: {} };
  new Function("require", "module", code)((id) => modules[id] ?? require(id), page);
  const content = h(localPlanner.LocalPlannerProvider, null, h(page.exports[name], props));
  return load(renderToStaticMarkup(h(LanguageProvider, { initialLanguage: "en" }, content)));
}

test("the planner and My artists show the same name for the same favorite", async () => {
  const artists = [
    { slug: "one", name: "Artist One", aliases: ["Old Name", "Shared Name"] },
    { slug: "echo-a", name: "Echo", aliases: [] },
    { slug: "echo-b", name: "Echo", aliases: [] },
  ];
  // An artist without a public page still makes an old name ambiguous.
  const unlisted = { slug: "two", name: "Artist Two", aliases: ["Shared Name"] };
  const lineups = {
    artistSlugsByFestival: {},
    legacyFavoriteSlugs: uniqueFavoriteSlugs(
      [...artists, unlisted],
      new Set(artists.map(({ slug }) => slug)),
    ),
  };
  const favorites = ["Shared Name", "Old Name", "artist:one", "artist:echo-b", "artist:gone"];
  const names = ["Shared Name", "Artist One", "Echo · echo-b", "gone"];

  const myArtists = await pageWithFavorites("FavoriteArtistsPage", favorites, {
    artists,
    festivals: [],
    lineups,
  });
  const planner = await pageWithFavorites("PlannerPage", favorites, {
    festivals: [],
    years: [],
    catalogueArtists: artists,
    lineups,
  });
  const texts = ($, selector) => Array.from($(selector), (element) => $(element).text());
  assert.deepEqual(texts(myArtists, "article h3, article strong").sort(), names.toSorted());
  assert.deepEqual(texts(planner, ".artistChips span"), names);
});
