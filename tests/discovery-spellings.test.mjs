import assert from "node:assert/strict";
import test from "node:test";
import {
  discoveryArtistChoices,
  discoveryFestivalSearchIndex,
  discoverySuggestionIndex,
  discoverySuggestions,
  matchingDiscoveryFestivalSlugs,
} from "../lib/discovery-suggestions.ts";

const festival = (slug, city, headliner) => ({
  slug,
  name: `Fest ${slug}`,
  city,
  country: "Germany",
  countryCode: "DE",
  headliners: [headliner],
  lineup: [],
});

test("plain spellings reach letters without a Unicode decomposition in results and suggestions", () => {
  const festivals = [
    festival("one", "Großstadt", "MØL"),
    festival("two", "Łąka", "Xmolx Act"),
    festival("three", "Ærø", "Œuvre Þræð Ŧaŋ"),
  ];
  const artists = festivals.map(({ slug, headliners: [name] }) => ({ slug, name, aliases: [] }));
  const results = discoveryFestivalSearchIndex(festivals, []);
  const suggestions = discoverySuggestionIndex(festivals, artists);
  for (const [query, expected] of [
    ["grossstadt", ["one"]],
    ["GROẞSTADT", ["one"]],
    ["laka", ["two"]],
    ["aero", ["three"]],
    ["mol", ["one", "two"]],
    ["møl", ["one", "two"]],
    ["oeuvre thraed", ["three"]],
    ["tan", ["three"]],
  ])
    assert.deepEqual([...matchingDiscoveryFestivalSlugs(query, results)], expected, query);
  const top = (query) => discoverySuggestions(query, suggestions, "en");
  assert.deepEqual(
    top("mol").artists.map(({ label }) => label),
    ["MØL", "Xmolx Act"],
  );
  assert.equal(top("grossstadt").cities[0].value, "Großstadt");
});

test("the artist filter accepts the spellings that the festival search accepts", () => {
  const artists = [
    { slug: "motorhead", name: "Motörhead", aliases: ["Verified Alias"] },
    { slug: "motorway", name: "Motorway", aliases: [] },
    { slug: "mgla", name: "MGŁA", aliases: [] },
  ];
  const found = (query) =>
    discoveryArtistChoices(query, artists, new Set(), "en").map(({ slug }) => slug);
  assert.deepEqual(found("motorhead"), ["motorhead"]);
  assert.deepEqual(found("MOTÖR"), ["motorhead", "motorway"]);
  assert.deepEqual(found("verified—alias"), ["motorhead"]);
  assert.deepEqual(found("motrohead"), ["motorhead"]);
  assert.deepEqual(found("mgl"), ["mgla"]);
  for (const query of ["", "  ", "—", "unrelated"]) assert.deepEqual(found(query), [], query);
});

test("a repeated artist search normalizes only the query", (t) => {
  const artists = ["Motörhead", "Mørk"].map((name) => ({ slug: name, name, aliases: ["Alias"] }));
  const normalize = t.mock.method(String.prototype, "normalize");
  const search = (query) => {
    normalize.mock.resetCalls();
    const found = discoveryArtistChoices(query, artists, new Set(), "en").map(({ name }) => name);
    return { found, names: normalize.mock.callCount() };
  };
  assert.deepEqual(search("motor"), { found: ["Motörhead"], names: 5 });
  assert.deepEqual(search("mork"), { found: ["Mørk"], names: 1 });
});

test("the artist filter offers favorites first and then the closest matches", () => {
  const artists = ["Amorphous Act", "Mørk", "Mor", "Morning Act", "Ämorous Act", "Zebra"].map(
    (name, index) => ({ slug: `artist-${index}`, name, aliases: [] }),
  );
  const names = (query, favorites) =>
    discoveryArtistChoices(query, artists, new Set(favorites), "en").map(({ name }) => name);
  const byRank = ["Mor", "Mørk", "Morning Act", "Ämorous Act", "Amorphous Act"];
  assert.deepEqual(names("mor", []), byRank);
  assert.deepEqual(names("mor", ["artist-0", "artist-5"]), [
    "Amorphous Act",
    ...byRank.slice(0, 4),
  ]);
  assert.deepEqual(names("", ["artist-5", "artist-1"]), ["Mørk", "Zebra"]);
  assert.deepEqual(names("—", ["artist-5"]), []);
});
