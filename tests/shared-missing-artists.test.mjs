import assert from "node:assert/strict";
import test from "node:test";
import { discoveryFromQuery } from "../lib/discovery-share.ts";

const lineups = {
  artistSlugsByFestival: { fest: ["known", "other"], unannounced: [] },
  legacyFavoriteSlugs: {},
};

/** Opens a filter link and returns the artist filter in use and the artists it had to leave out. */
function open(query) {
  const { filters, missingArtists } = discoveryFromQuery(new URLSearchParams(query), lineups);
  const { artistSelection: selection = [], artistMatch: mode = "all" } = filters;
  return { selection, mode, missing: missingArtists };
}

test("a link reports every artist that no announced lineup includes", () => {
  for (const missing of [["gone"], ["gone", "left"]]) {
    const query = `filters=1&matchArtist=${missing.join("&matchArtist=")}`;
    assert.deepEqual(open(query), { selection: [], mode: "all", missing });
  }
});

test("a link keeps its known artist and reports the missing one in both match modes", () => {
  for (const mode of ["all", "any"]) {
    const query = `filters=1&matchArtist=gone&matchArtist=known&artistMatch=${mode}`;
    assert.deepEqual(open(query), { selection: ["known"], mode, missing: ["gone"] });
  }
});

test("known, absent, malformed and sort-only artists are not reported as missing", () => {
  for (const [query, selection] of [
    ["matchArtist=known&matchArtist=other", ["known", "other"]],
    ["country=DE", []],
    ["matchArtist=%00&matchArtist=../gone&matchArtist=Gone&matchArtist=", []],
    ["sort=favorites&artist=gone", []],
  ]) {
    assert.deepEqual(open(`filters=1&${query}`), { selection, mode: "all", missing: [] }, query);
  }
});
