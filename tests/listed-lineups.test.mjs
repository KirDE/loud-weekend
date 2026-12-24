import assert from "node:assert/strict";
import test from "node:test";
import { festivalArtistMatch } from "../lib/discovery-artists.ts";
import { shareableFavoriteSlugs } from "../lib/discovery-share.ts";
import {
  discoverySorts,
  lineupsOfFestivals,
  sortDiscoveryFestivals,
  uniqueFavoriteSlugs,
} from "../lib/discovery-sort.ts";
import { compareFestivalLineups } from "../lib/festival-comparison.ts";
import { festival } from "./support/catalog.ts";

const artists = [
  { slug: "alpha", name: "Alpha Act", aliases: ["Old Alpha", "Shared Name"] },
  { slug: "beta", name: "Beta Act", aliases: [] },
  { slug: "gamma", name: "Gamma Act", aliases: ["Old Gamma"] },
  { slug: "only-elsewhere", name: "Act Elsewhere", aliases: ["Shared Name"] },
];
const complete = {
  artistSlugsByFestival: {
    one: ["alpha", "beta"],
    two: ["gamma", "beta", "alpha"],
    three: ["beta"],
    paused: [],
    elsewhere: ["only-elsewhere", "beta"],
  },
  artistNamesBySlug: Object.fromEntries(artists.map(({ slug, name }) => [slug, name])),
  legacyFavoriteSlugs: uniqueFavoriteSlugs(artists, new Set(artists.map(({ slug }) => slug))),
};
const listed = ["one", "two", "three", "paused"].map((slug, index) => ({
  ...festival,
  slug,
  name: `Festival ${slug}`,
  startDate: `2027-06-${20 - index}`,
  endDate: `2027-06-${21 - index}`,
}));
const reduced = lineupsOfFestivals(listed, complete);

test("a page keeps only the line-ups, artist names and favourite names of its festivals", () => {
  assert.deepEqual(lineupsOfFestivals([{ slug: "one" }, { slug: "paused" }], complete), {
    artistSlugsByFestival: { one: ["alpha", "beta"], paused: [] },
    artistNamesBySlug: { alpha: "Alpha Act", beta: "Beta Act" },
    legacyFavoriteSlugs: { "Alpha Act": "alpha", "Old Alpha": "alpha", "Beta Act": "beta" },
  });
  assert.doesNotMatch(JSON.stringify(reduced), /elsewhere/i);
});

test("a name that is ambiguous in the whole catalogue identifies nobody on a smaller page", () => {
  const acts = new Set(Object.keys(reduced.artistNamesBySlug));
  const here = artists.filter(({ slug }) => acts.has(slug));
  assert.equal(uniqueFavoriteSlugs(here, acts)["Shared Name"], "alpha");
  assert.ok(!Object.hasOwn(reduced.legacyFavoriteSlugs, "Shared Name"));
});

test("sorting, artist matches, sharing and comparison give the same result as all line-ups", () => {
  const acts = new Set(Object.values(reduced.artistSlugsByFestival).flat());
  for (const favorites of [
    [],
    ["Old Gamma"],
    ["artist:beta", "Old Alpha"],
    ["Shared Name", "Act Elsewhere", "artist:only-elsewhere", "artist:gamma"],
  ]) {
    for (const sort of discoverySorts) {
      const order = (lineups) =>
        sortDiscoveryFestivals(listed, sort, {
          locale: "en",
          origin: { latitude: 52, longitude: 13 },
          favorites,
          lineups,
        }).map(({ slug }) => slug);
      assert.deepEqual(order(reduced), order(complete), `${sort}: ${favorites}`);
    }
    assert.deepEqual(
      shareableFavoriteSlugs(favorites, reduced),
      shareableFavoriteSlugs(favorites, complete).filter((slug) => acts.has(slug)),
    );
  }
  const selected = ["alpha", "only-elsewhere"];
  for (const item of listed)
    assert.deepEqual(
      festivalArtistMatch(item, selected, reduced),
      festivalArtistMatch(item, selected, complete),
    );
  const announced = listed.slice(0, 3);
  assert.deepEqual(compareFestivalLineups(announced, reduced).sharedAcrossAll, ["beta"]);
  for (const items of [announced, listed.slice(1)])
    assert.deepEqual(
      compareFestivalLineups(items, reduced),
      compareFestivalLineups(items, complete),
    );
});
