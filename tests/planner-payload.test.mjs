import assert from "node:assert/strict";
import test from "node:test";
import { playlistCatalogue } from "../lib/planner-payload.ts";
import { artist, festival } from "./support/catalog.ts";

const catalogue = {
  festivals: [{ ...festival, lineup: ["Second Artist"] }],
  artists: [artist, { ...artist, slug: "without-festival", name: "Without Festival" }],
  discoveryLineups: {
    artistSlugsByFestival: { [festival.slug]: [artist.slug] },
    legacyFavoriteSlugs: { [artist.name]: artist.slug },
    artistNamesBySlug: { [artist.slug]: artist.name },
  },
};
const { slug, name, editionYear, officialUrl } = festival;

test("the playlist page gets line-ups by slug and only artists that play at a festival", () => {
  assert.deepEqual(playlistCatalogue(catalogue), {
    festivals: [{ slug, name, editionYear, officialUrl }],
    artists: [{ slug: artist.slug, name: artist.name }],
    lineups: {
      artistSlugsByFestival: { [slug]: [artist.slug] },
      legacyFavoriteSlugs: { [artist.name]: artist.slug },
    },
  });
});
