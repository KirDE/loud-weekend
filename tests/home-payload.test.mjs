import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HomeCatalogue } from "../components/HomeCatalogue.tsx";
import { HomeContent } from "../components/HomeContent.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { uniqueFavoriteSlugs } from "../lib/discovery-sort.ts";
import { packHomeCatalogue, unpackHomeCatalogue } from "../lib/home-payload.ts";
import { festival } from "./support/catalog.ts";

const artists = [
  { slug: "alpha", name: "Alpha Act", aliases: ["Alfa"] },
  { slug: "homonym-a", name: "Homonym", aliases: [] },
  { slug: "homonym-b", name: "Homonym", aliases: ["Second Spelling"] },
  { slug: "quoted", name: 'The "Quoted" <Act>', aliases: ["Shared Alias"] },
  { slug: "without-lineup", name: "Without Line-up", aliases: [] },
];
const announced = {
  ...festival,
  slug: "announced",
  headliners: ['The "Quoted" <Act>', "Homonym"],
  lineup: ["Alpha Act"],
  finalLineup: true,
  hasLogo: true,
  ticketStatus: "available",
  ticketsUrl: "https://tickets.example.test/",
  timetable: [{ date: "2027-06-10", stage: "Main", start: "18:00", artist: "Alpha Act" }],
  freshness: { checkedAt: "2026-11-20T11:00:00.000Z", sourceCheckStale: false },
};
const paused = {
  ...festival,
  slug: "paused",
  headliners: ["Not Shown"],
  lineup: [],
  editionLifecycle: {
    festivalSlug: "paused",
    editionYear: 2027,
    lifecycle: "hiatus",
    announcedReturnYear: null,
    alternativeEvent: null,
    sourceUrl: festival.officialUrl,
    observedAt: "2026-11-20T11:00:00.000Z",
    approvedAt: "2026-11-21T11:00:00.000Z",
  },
};
const catalogue = {
  festivals: [announced, paused, { ...festival, headliners: [], city: undefined }],
  artists,
  discoveryLineups: {
    artistSlugsByFestival: {
      announced: ["quoted", "homonym-b", "alpha"],
      paused: [],
      [festival.slug]: [],
    },
    artistNamesBySlug: Object.fromEntries(artists.map(({ slug, name }) => [slug, name])),
    // The repository also compares artists that no current edition announces.
    legacyFavoriteSlugs: {
      ...uniqueFavoriteSlugs(
        [...artists, { slug: "retired", name: "Retired", aliases: ["Shared Alias"] }],
        new Set(artists.map(({ slug }) => slug)),
      ),
      // This record was joined into "Alpha Act".
      "artist:alfa": "alpha",
    },
  },
};
const announcedArtists = [artists[0], artists[2], artists[3]];
const payload = JSON.parse(JSON.stringify(packHomeCatalogue(catalogue)));
const unpacked = unpackHomeCatalogue(payload);

test("the home page restores line-ups, favourites and artist names from its payload", () => {
  assert.deepEqual(unpacked.discoveryLineups, catalogue.discoveryLineups);
  assert.ok(!("Shared Alias" in unpacked.discoveryLineups.legacyFavoriteSlugs));
  assert.deepEqual(unpacked.suggestionArtists, artists);
  assert.deepEqual(unpacked.matchingArtists, announcedArtists);
  const { timetable: _timetable, freshness: _freshness, ...shown } = announced;
  assert.deepEqual(unpacked.festivals[0], shown);
});

test("the home payload names each artist once and leaves out facts that the page does not show", () => {
  const text = JSON.stringify(payload);
  assert.equal(text.split("Alpha Act").length, 2);
  assert.doesNotMatch(text, /timetable|sourceCheckStale|Not Shown/);
});

for (const language of ["en", "de", "ru"]) {
  test(`the home page shows the same content from its payload in ${language}`, () => {
    const props = { years: [2027], freshness: {} };
    const [before, after] = [
      h(HomeContent, {
        ...props,
        festivals: catalogue.festivals,
        discoveryLineups: catalogue.discoveryLineups,
        suggestionArtists: artists,
        matchingArtists: announcedArtists,
      }),
      h(HomeCatalogue, { ...props, catalogue: payload }),
    ].map((content) =>
      renderToStaticMarkup(
        h(LanguageProvider, { initialLanguage: language }, h(LocalPlannerProvider, null, content)),
      ),
    );
    assert.ok(before.includes("Homonym"));
    assert.equal(after, before);
  });
}
