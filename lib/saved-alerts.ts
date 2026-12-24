import type { CatalogSnapshot } from "./catalog/repository.ts";
import { favoriteArtistSlug } from "./favorite-artists.ts";
import { isCalendarAttendance } from "./planning.ts";

/** Most alerts that one request may save, counted as festivals × event types + artists. */
export const maxBatchAlerts = 1000;

export const batchSize = (batch: {
  festivalIds: string[];
  eventTypes: string[];
  artistSlugs: string[];
}) => batch.festivalIds.length * batch.eventTypes.length + batch.artistSlugs.length;

export type AlertCatalogue = ReturnType<typeof alertCatalogue>;

/** The catalogue facts that the alert settings need. */
export function alertCatalogue({
  festivals,
  artists,
  discoveryLineups,
}: Pick<CatalogSnapshot, "festivals" | "artists" | "discoveryLineups">) {
  return {
    festivals: festivals.map(({ slug, name, editionYear }) => ({ id: slug, name, editionYear })),
    artists: artists.map(({ slug, name, identityState }) => ({
      id: slug,
      name,
      verified: identityState === "linked",
    })),
    legacySlugs: discoveryLineups.legacyFavoriteSlugs,
  };
}

/** What the visitor saved, split into possible alerts and artists without a verified identity. */
export function savedForAlerts(
  planner: {
    favoriteFestivals: string[];
    favoriteArtists: string[];
    editionAttendance: (slug: string, year?: number) => unknown;
  },
  { festivals, artists, legacySlugs }: AlertCatalogue,
) {
  const byId = new Map(artists.map((artist) => [artist.id, artist]));
  const verified = new Map<string, { id: string; name: string }>();
  const unverified = new Set<string>();
  for (const key of planner.favoriteArtists) {
    const id = favoriteArtistSlug(key, legacySlugs);
    const artist = byId.get(id ?? "");
    if (artist?.verified) verified.set(artist.id, artist);
    else unverified.add(artist?.name ?? id ?? key);
  }
  return {
    festivals: festivals.filter(
      ({ id, editionYear }) =>
        planner.favoriteFestivals.includes(id) ||
        isCalendarAttendance(planner.editionAttendance(id, editionYear)),
    ),
    artists: [...verified.values()],
    unverified: [...unverified],
  };
}
