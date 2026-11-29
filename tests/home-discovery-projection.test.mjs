import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "esbuild";
import { sharedSeasonYear } from "../lib/catalog/seasons.ts";

const source = await readFile(new URL("../lib/home-metadata.ts", import.meta.url), "utf8");
const { code } = await transform(source, { loader: "ts", format: "cjs" });
function homeReader(catalogue) {
  const module = { exports: {} };
  const dependencies = {
    react: { cache: (read) => read },
    "./catalog/repository": {
      getCatalog: async (options) => {
        assert.deepEqual(options, { includeFreshness: true, includeComparisonTripFacts: true });
        return catalogue;
      },
    },
    "./catalog/seasons": { sharedSeasonYear },
  };
  new Function("require", "module", "exports", code)(
    (id) => {
      assert.ok(Object.hasOwn(dependencies, id), `Unexpected reader dependency: ${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
  );
  return module.exports.getHomeCatalog;
}

test("home client data omits detail-only schedules without mutating season or catalogue facts", async () => {
  const timetable = [
    { artist: "Fixture Artist", date: "2027-06-01", sourceUrl: "https://fixture.test/" },
  ];
  const lineupDays = [{ artist: "Fixture Artist", dates: ["2027-06-01"] }];
  const festival = Object.freeze({
    slug: "fixture",
    editionYear: 2027,
    headliners: ["Fixture Artist"],
    lineup: [],
    timetable,
    lineupDays,
    comparisonTripFacts: { camping: [], arrival: [] },
    venue: { name: "Fixture venue" },
    freshness: { sourceCheckStale: true },
  });
  const catalogue = {
    festivals: [festival],
    editions: [{ ...festival, recordState: "current" }],
    discoveryLineups: { artistSlugsByFestival: { fixture: ["fixture-artist"] } },
    artists: [{ slug: "fixture-artist", name: "Fixture Artist", aliases: ["Fixture alias"] }],
    freshness: { checkedAt: "2026-11-28T00:00:00Z" },
  };
  const before = JSON.stringify(catalogue);
  const home = await homeReader(catalogue)();
  assert.equal(Object.hasOwn(home.festivals[0], "timetable"), false);
  assert.equal(Object.hasOwn(home.festivals[0], "lineupDays"), false);
  assert.deepEqual(home.festivals[0].headliners, festival.headliners);
  assert.deepEqual(home.festivals[0].comparisonTripFacts, festival.comparisonTripFacts);
  assert.deepEqual(home.festivals[0].venue, festival.venue);
  assert.deepEqual(home.festivals[0].freshness, festival.freshness);
  assert.equal(home.editions, catalogue.editions);
  assert.deepEqual(home.editions[0].timetable, timetable);
  assert.equal(home.discoveryLineups, catalogue.discoveryLineups);
  assert.deepEqual(home.matchingArtists, [{ slug: "fixture-artist", name: "Fixture Artist" }]);
  assert.deepEqual(home.suggestionArtists[0].aliases, ["Fixture alias"]);
  assert.equal(JSON.stringify(catalogue), before);
});
