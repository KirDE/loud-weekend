import assert from "node:assert/strict";
import test from "node:test";
import { festivalsForBands } from "../lib/festival-match.ts";
import { festival as fixture } from "./support/catalog.ts";

const noDates = { startDate: undefined, endDate: undefined };
const fest = (slug, values = {}) => ({ ...fixture, slug, name: slug, genres: [], ...values });
const match = (bands, festivals, rosters, genresByArtist = {}) =>
  festivalsForBands(bands, festivals, {
    lineups: { artistSlugsByFestival: rosters, legacyFavoriteSlugs: {} },
    genresByArtist,
    today: "2027-06-01",
    locale: "en",
  });
const slugs = (rows) => rows.map(({ festival }) => festival.slug);
/** The list from every starting point, forwards and backwards. */
const reordered = (items) =>
  [items, items.toReversed()].flatMap((list) =>
    list.map((_, start) => [...list.slice(start), ...list.slice(0, start)]),
  );

test("many songs of one band never outweigh a second band", () => {
  const bands = [
    { slug: "a", songs: 500 },
    { slug: "b", songs: 1 },
    { slug: "c", songs: 1, uncertain: true },
  ];
  const { matches } = match(bands, [fest("x"), fest("y")], { x: ["a"], y: ["c", "b", "other"] });
  assert.deepEqual(slugs(matches), ["y", "x"]);
  assert.deepEqual(matches[0].bands, bands.slice(1));
  assert.deepEqual(matches[1].bands, bands.slice(0, 1));
});

test("the festival with more bands comes first, whatever the input order is", () => {
  const bands = Array.from({ length: 12 }, (_, i) => ({ slug: `act-${i}`, songs: 12 - i }));
  const festivals = [3, 12, 7, 1, 9].map((count) => fest(`plays-${count}`));
  // The festivals with fewer bands have the bands with more songs.
  const rosters = Object.fromEntries(
    [3, 12, 7, 1, 9].map((count) => [
      `plays-${count}`,
      bands.slice(0, count).map(({ slug }) => slug),
    ]),
  );
  for (const list of reordered(festivals))
    for (const chosen of [bands, bands.toReversed()]) {
      const { matches } = match(chosen, list, rosters);
      assert.deepEqual(slugs(matches), ["plays-12", "plays-9", "plays-7", "plays-3", "plays-1"]);
      assert.deepEqual(matches[0].bands, bands);
    }
});

test("songs, genres, first day, name and slug decide in this order", () => {
  const bands = [
    { slug: "a", songs: 3 },
    { slug: "b", songs: 2 },
    { slug: "c", songs: 2 },
  ];
  // Each festival would be last by the criteria after the one that puts it here.
  const festivals = [
    fest("z-songs", { name: "Zulu", ...noDates }),
    fest("y-genres", { name: "Yankee", genres: [" Doom   METAL "], ...noDates }),
    fest("x-early", { name: "Xray", startDate: "2027-06-03" }),
    fest("w-later", { name: "Whisky" }),
    fest("v-name", { name: "Älter", ...noDates }),
    fest("t-slug", { name: "Beta", ...noDates }),
    fest("u-slug", { name: "beta", ...noDates }),
  ];
  const expected = slugs(festivals.map((festival) => ({ festival })));
  const genres = { b: ["Doom Metal", "doom metal"] };
  const rosters = Object.fromEntries(expected.map((slug) => [slug, ["b", "c"]]));
  rosters["z-songs"] = ["a", "b"];
  for (const list of reordered(festivals)) {
    const { matches, lineupUnknown } = match(bands, list, rosters, genres);
    assert.deepEqual(slugs(matches), expected);
    assert.deepEqual(matches[1].sharedGenres, ["doom metal"]);
    assert.deepEqual(lineupUnknown, []);
    // Without line-ups the same rules apply from the genres on.
    const unknown = match(bands, list, {}, genres).lineupUnknown;
    assert.deepEqual(slugs(unknown), [...expected.slice(1), "z-songs"]);
  }
});

test("a festival without a published line-up is unknown and not without a match", () => {
  const festivals = [
    fest("tba", { genres: ["Folk", "Sludge"] }),
    fest("empty"),
    fest("others", { genres: ["Folk"] }),
  ];
  const genres = { a: ["Folk"], other: ["Sludge"] };
  assert.deepEqual(match([{ slug: "a" }], festivals, { empty: [], others: ["other"] }, genres), {
    matches: [],
    lineupUnknown: [
      { festival: festivals[0], sharedGenres: ["folk"] },
      { festival: festivals[1], sharedGenres: [] },
    ],
  });
});

test("only the five genres that most of the bands have count, equal counts by name", () => {
  const genres = { a: ["F", "E", "D"], b: ["F", "C", "B", "A"], constructor: ["Z"] };
  const all = fest("all", { genres: ["A", "B", "C", "D", "E", "F", "Z"] });
  const { lineupUnknown } = match([{ slug: "a", songs: 90 }, { slug: "b" }], [all], {}, genres);
  assert.deepEqual(lineupUnknown[0].sharedGenres, ["a", "b", "c", "d", "f"]);
  // A band without genres in the catalogue is normal.
  assert.deepEqual(match([{ slug: "constructor" }], [all], {}).lineupUnknown[0].sharedGenres, []);
});

test("no match and an empty list of bands give no matches", () => {
  const festivals = [fest("known"), fest("tba")];
  for (const bands of [[], [{ slug: "nowhere", songs: 40 }]]) {
    const result = match(bands, festivals, { known: ["a"] });
    assert.deepEqual(result.matches, []);
    assert.deepEqual(slugs(result.lineupUnknown), ["tba"]);
  }
  assert.deepEqual(match([{ slug: "a" }], [], {}), { matches: [], lineupUnknown: [] });
});

test("paused and finished editions are left out, and the last day still counts", () => {
  const paused = fest("paused", {
    editionLifecycle: {
      festivalSlug: "paused",
      editionYear: fixture.editionYear,
      lifecycle: "hiatus",
      announcedReturnYear: null,
      alternativeEvent: null,
      sourceUrl: fixture.officialUrl,
      observedAt: "2026-11-22T18:00:00.000Z",
      approvedAt: "2026-11-22T19:00:00.000Z",
    },
  });
  const festivals = [
    paused,
    fest("finished", { startDate: "2027-05-29", endDate: "2027-05-31" }),
    fest("last-day", { startDate: "2027-05-30", endDate: "2027-06-01" }),
    fest("no-dates", noDates),
  ];
  const rosters = Object.fromEntries(festivals.map(({ slug }) => [slug, ["a"]]));
  assert.deepEqual(slugs(match([{ slug: "a" }], festivals, rosters).matches), [
    "last-day",
    "no-dates",
  ]);
  assert.deepEqual(slugs(match([{ slug: "a" }], festivals, {}).lineupUnknown), [
    "last-day",
    "no-dates",
  ]);
});

test("a repeated band counts once, and its songs add up", () => {
  const bands = [
    { slug: "a", songs: 4, uncertain: true },
    { slug: "b", songs: 8 },
    { slug: "a" },
    { slug: "a", songs: 5, uncertain: true },
    { slug: "c", uncertain: true },
    { slug: "c", uncertain: true },
  ];
  const { matches } = match(bands, [fest("x"), fest("y")], { x: ["b", "c", "a"], y: ["a", "a"] });
  // One certain entry is enough, and a band without a number does not get one.
  assert.deepEqual(matches[0].bands, [
    { slug: "a", songs: 9, uncertain: undefined },
    { slug: "b", songs: 8 },
    { slug: "c", songs: undefined, uncertain: true },
  ]);
  assert.equal(matches[1].bands.length, 1);
});

test("one band counts at most ten songs, and a band without a number counts one", () => {
  const order = (left, right) =>
    slugs(
      match(
        [
          { slug: "a", songs: left },
          { slug: "b", songs: right },
        ],
        [fest("plays-a", { startDate: "2027-06-09" }), fest("plays-b")],
        { "plays-a": ["a"], "plays-b": ["b"] },
      ).matches,
    );
  assert.deepEqual(order(9, 10), ["plays-b", "plays-a"]);
  // Equal counts: the earlier festival comes first.
  assert.deepEqual(order(10, 500), ["plays-a", "plays-b"]);
  assert.deepEqual(order(undefined, 1), ["plays-a", "plays-b"]);
  assert.deepEqual(order(undefined, 2), ["plays-b", "plays-a"]);
});
