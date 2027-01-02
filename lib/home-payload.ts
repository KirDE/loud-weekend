import type { CatalogSnapshot } from "./catalog/repository.ts";
import { uniqueFavoriteSlugs, type DiscoveryLineups } from "./discovery-sort.ts";
import type { SuggestionArtist } from "./discovery-suggestions.ts";
import type { Festival } from "./domain/festival.ts";
import { isFavoriteArtistKey } from "./favorite-artists.ts";

// What the cards, filters, map and comparison of the home page use, apart from the line-up.
const festivalFields = [
  "slug",
  "name",
  "country",
  "countryCode",
  "city",
  "coordinates",
  "venue",
  "startDate",
  "endDate",
  "editionYear",
  "editionLifecycle",
  "finalLineup",
  "genres",
  "officialUrl",
  "hasLogo",
  "ticketsUrl",
  "ticketStatus",
  "ticketOffers",
  "comparisonTripFacts",
  "sourceDeprecated",
  // Only required by the Festival type.
  "status",
  "updatedAt",
] as const satisfies readonly (keyof Festival)[];

export type HomePayload = ReturnType<typeof packHomeCatalogue>;

/**
 * The catalogue as the home page sends it to the browser. The search, the artist filter, the favourites and
 * the comparison all need the artist names: each name is sent once, and line-ups refer to it by position.
 */
export function packHomeCatalogue({
  festivals,
  artists,
  discoveryLineups,
}: Pick<CatalogSnapshot, "artists" | "discoveryLineups"> & {
  /** The playlist page passes and gets only a few fields. */
  festivals: readonly (Pick<Festival, "slug" | "headliners"> & Partial<Festival>)[];
}) {
  const positions = new Map(artists.map(({ slug }, position) => [slug, position]));
  const favoriteNames = uniqueFavoriteSlugs(artists, new Set(positions.keys()));
  return {
    artists: artists.map(({ slug, name, aliases }) => [slug, name, ...aliases] as const),
    // These names also belong to an artist without a current line-up, so they do not identify a favourite.
    ambiguousNames: Object.keys(favoriteNames).filter(
      (name) => !Object.hasOwn(discoveryLineups.legacyFavoriteSlugs, name),
    ),
    // Saved favourites and shared links can still name a record that was joined into another artist.
    joinedArtists: Object.entries(discoveryLineups.legacyFavoriteSlugs).flatMap(([key, slug]) =>
      isFavoriteArtistKey(key) ? [[key, positions.get(slug)!] as const] : [],
    ),
    festivals: festivals.map((festival) => ({
      ...(Object.fromEntries(
        festivalFields.flatMap((key) =>
          festival[key] === undefined ? [] : [[key, festival[key]]],
        ),
      ) as Pick<Festival, (typeof festivalFields)[number]>),
      // The headliners come first. A paused edition has no acts.
      acts: discoveryLineups.artistSlugsByFestival[festival.slug].map((slug) =>
        positions.get(slug)!,
      ),
      headlinerCount: festival.headliners.length,
    })),
  };
}

export function unpackHomeCatalogue({
  artists,
  ambiguousNames,
  joinedArtists,
  festivals,
}: HomePayload) {
  const suggestionArtists: SuggestionArtist[] = artists.map(([slug, name, ...aliases]) => ({
    slug,
    name,
    aliases,
  }));
  const artistNamesBySlug = Object.fromEntries(artists.map(([slug, name]) => [slug, name]));
  const legacyFavoriteSlugs = uniqueFavoriteSlugs(
    suggestionArtists,
    new Set(Object.keys(artistNamesBySlug)),
  );
  for (const name of ambiguousNames) delete legacyFavoriteSlugs[name];
  for (const [key, position] of joinedArtists) legacyFavoriteSlugs[key] = artists[position][0];
  const discoveryLineups: DiscoveryLineups = {
    artistSlugsByFestival: Object.fromEntries(
      festivals.map(({ slug, acts }) => [slug, acts.map((position) => artists[position][0])]),
    ),
    artistNamesBySlug,
    legacyFavoriteSlugs,
  };
  const announced = new Set(festivals.flatMap(({ acts }) => acts));
  return {
    festivals: festivals.map(({ acts, headlinerCount, ...festival }): Festival => {
      const names = acts.map((position) => artists[position][1]);
      return {
        ...festival,
        headliners: names.slice(0, headlinerCount),
        lineup: names.slice(headlinerCount),
      };
    }),
    discoveryLineups,
    suggestionArtists,
    matchingArtists: suggestionArtists.filter((_, position) => announced.has(position)),
  };
}
