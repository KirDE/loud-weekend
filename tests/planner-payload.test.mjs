import assert from "node:assert/strict";
import test from "node:test";
import { unpackHomeCatalogue } from "../lib/home-payload.ts";
import {
  budgetFestivals,
  calendarFestivals,
  planFestivals,
  playlistCatalogue,
} from "../lib/planner-payload.ts";
import { artist, festival } from "./support/catalog.ts";

const festivals = [{ ...festival, lineup: ["Second Artist"] }];
const artists = [artist];
const discoveryLineups = {
  artistSlugsByFestival: { [festival.slug]: [artist.slug] },
  legacyFavoriteSlugs: { [artist.name]: artist.slug },
  artistNamesBySlug: { [artist.slug]: artist.name },
};
const { slug, name, editionYear, officialUrl } = festival;

test("the playlist page gets few facts and rebuilds the line-ups", () => {
  const catalogue = playlistCatalogue({ festivals, artists, discoveryLineups });
  assert.deepEqual(catalogue.festivals, [
    { slug, name, editionYear, officialUrl, acts: [0], headlinerCount: 1 },
  ]);
  const unpacked = unpackHomeCatalogue(catalogue);
  assert.deepEqual(unpacked.discoveryLineups, discoveryLineups);
  assert.deepEqual(unpacked.suggestionArtists, [
    { slug: artist.slug, name: artist.name, aliases: [] },
  ]);
});

test("the plan, the calendar and the budgets get no line-ups", () => {
  const { city, country, countryCode, startDate, endDate, updatedAt, coordinates } = festival;
  const plan = {
    slug,
    name,
    city,
    country,
    countryCode,
    startDate,
    endDate,
    editionYear,
    officialUrl,
    updatedAt,
  };
  assert.deepEqual(planFestivals(festivals), [plan]);
  assert.deepEqual(calendarFestivals(festivals), [{ ...plan, coordinates }]);
  assert.deepEqual(budgetFestivals(festivals), [
    { slug, name, editionYear, ticketReference: undefined },
  ]);
});
