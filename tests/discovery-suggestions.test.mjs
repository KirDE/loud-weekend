import assert from "node:assert/strict";
import test from "node:test";
import {
  discoveryFestivalSearchIndex,
  discoverySuggestionIndex,
  discoverySuggestions,
  matchingDiscoveryFestivalSlugs,
  recordsByName,
} from "../lib/discovery-suggestions.ts";

const festivals = [
  { slug: "synthetic", name: "Électrique-Festival", city: "Köln", countryCode: "DE" },
];
const artists = [
  { slug: "electric-callboy", name: "Electric Callboy", aliases: ["Eskimo Callboy"] },
  { slug: "callboy-other", name: "Callboy", aliases: ["Eskimo Callboy"] },
  { slug: "skald", name: "SKÁLD", aliases: [] },
];
const index = discoverySuggestionIndex(festivals, artists);

test("normalizes punctuation and accents, preserves separate canonical aliases and tolerates one typo", () => {
  const get = (query) => discoverySuggestions(query, index, "en");
  assert.deepEqual(
    get("Eskimo—Callboy").artists.map((row) => row.href),
    ["/artists/callboy-other/", "/artists/electric-callboy/"],
  );
  assert.equal(get("electirc callboy").artists[0].id, "electric-callboy");
  assert.equal(get("electirc callbxy").artists.length, 0);
  assert.equal(get("skald").artists[0].id, "skald");
  assert.equal(get("electrique festival").festivals[0].id, "synthetic");
  assert.equal(get("koln").cities[0].value, "Köln");
  assert.deepEqual(get("x"), { festivals: [], artists: [], cities: [] });
});

test("records are found by name with the rules of the search and keep their order", () => {
  const names = ["Zeta Festival", "Électrique-Festival", "Ångstrom", "Festival"];
  const found = (query) =>
    recordsByName(
      query,
      names.map((name) => ({ name })),
    ).map(({ name }) => name);
  assert.deepEqual(found(" "), names);
  assert.deepEqual(found("festival"), ["Zeta Festival", "Électrique-Festival", "Festival"]);
  assert.deepEqual(found("electrique f"), ["Électrique-Festival"]);
  assert.deepEqual(found("angstorm"), ["Ångstrom"]);
  assert.deepEqual(found("?"), []);
  assert.deepEqual(found("nothing"), []);
});

test("festival suggestions link to the displayed edition without guessing a missing year", () => {
  const [festival] = festivals;
  for (const locale of ["en-US", "de-DE", "ru-RU"]) {
    for (const editionYear of [2026, 2028, undefined]) {
      const options = discoverySuggestionIndex(
        [{ ...festival, editionYear, startDate: "2027-07-01" }],
        artists,
      );
      const [match] = discoverySuggestions("electrique festival", options, locale).festivals;
      assert.equal(
        match.href,
        editionYear ? `/festivals/synthetic/${editionYear}/` : "/festivals/synthetic/",
        `${locale}: ${editionYear ?? "unknown season"}`,
      );
    }
  }
});

test("large catalogues return a bounded, deterministic set per category", () => {
  const large = discoverySuggestionIndex(
    festivals,
    Array.from({ length: 3000 }, (_, index) => ({
      slug: `sample-artist-${index}`,
      name: `Sample Artist ${String(index).padStart(4, "0")}`,
      aliases: [],
    })).reverse(),
  );
  const result = discoverySuggestions("sample artist", large, "en");
  assert.deepEqual(
    result.artists.map((row) => row.id),
    ["sample-artist-0", "sample-artist-1", "sample-artist-2", "sample-artist-3"],
  );
});

test("results share normalized search ranking and associate aliases only through roster IDs", () => {
  const catalogue = [
    {
      ...festivals[0],
      country: "Germany",
      headliners: ["Motörhead"],
      lineup: [],
    },
    {
      slug: "different-fest",
      name: "Different Fest",
      country: "Austria",
      countryCode: "AT",
      headliners: ["The Noise"],
      lineup: [],
    },
    {
      slug: "unlinked-fest",
      name: "Unlinked Fest",
      country: "France",
      countryCode: "FR",
      headliners: ["Motörhead"],
      lineup: [],
    },
  ];
  const publicArtists = [
    { slug: "motorhead", name: "Motörhead", aliases: ["Verified Alias"] },
    { slug: "other-motorhead", name: "Motörhead", aliases: [] },
    { slug: "the-noise", name: "The Noise", aliases: [] },
  ];
  const lineups = {
    artistSlugsByFestival: {
      synthetic: ["motorhead"],
      "different-fest": ["the-noise"],
      "unlinked-fest": ["other-motorhead"],
    },
    legacyFavoriteSlugs: {},
  };
  const rows = discoveryFestivalSearchIndex(catalogue, publicArtists, lineups);
  const results = (query) => [...matchingDiscoveryFestivalSlugs(query, rows)];
  assert.deepEqual(results("motorhead"), ["synthetic", "unlinked-fest"]);
  assert.deepEqual(results("motrohead"), ["synthetic", "unlinked-fest"]);
  assert.deepEqual(results("Verified—Alias"), ["synthetic"]);
  assert.deepEqual(results("verified alais"), ["synthetic"]);
  assert.deepEqual(results("motrohexz"), []);
  assert.deepEqual(results("koLn"), ["synthetic"]);
  assert.deepEqual(results("electrique—festival"), ["synthetic"]);
  assert.deepEqual(results("germany"), ["synthetic"]);
  assert.deepEqual(results("  "), ["synthetic", "different-fest", "unlinked-fest"]);

  const suggestions = discoverySuggestionIndex(catalogue, publicArtists);
  for (const locale of ["en-US", "de-DE", "ru-RU"]) {
    assert.deepEqual(
      discoverySuggestions("verified alais", suggestions, locale).artists.map(({ id }) => id),
      ["motorhead"],
    );
    assert.deepEqual(results("verified alais"), ["synthetic"]);
  }
});

test("a literal festival match suppresses near-name typo alternatives in both surfaces", () => {
  const entries = [
    {
      ...festivals[0],
      slug: "synthetic-fest",
      name: "Synthetic Fest",
      country: "Germany",
      headliners: [],
      lineup: [],
    },
    {
      ...festivals[0],
      slug: "synthetic-west",
      name: "Synthetic West",
      country: "France",
      headliners: [],
      lineup: [],
    },
  ];
  const results = discoveryFestivalSearchIndex(entries, []);
  const suggestions = discoverySuggestionIndex(entries, []);
  for (const [query, expected] of [
    ["Synthetic Fest", ["synthetic-fest"]],
    ["Synthetic Wset", ["synthetic-west"]],
  ]) {
    assert.deepEqual([...matchingDiscoveryFestivalSlugs(query, results)], expected);
    assert.deepEqual(
      discoverySuggestions(query, suggestions, "en").festivals.map(({ id }) => id),
      expected,
    );
  }
});
