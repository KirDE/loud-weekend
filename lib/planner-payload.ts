import type { CatalogSnapshot } from "./catalog/repository";
import type { Festival } from "./domain/festival";

// Everything that a page passes to the browser counts: docs/performance/catalogue-mobile.md#size-of-the-html

function pickFields<Field extends keyof Festival>(
  festivals: readonly Festival[],
  fields: readonly Field[],
) {
  return festivals.map(
    (festival) =>
      Object.fromEntries(
        fields.flatMap((field) =>
          festival[field] === undefined ? [] : [[field, festival[field]]],
        ),
      ) as Pick<Festival, Field>,
  );
}

type Catalogue = Pick<CatalogSnapshot, "festivals" | "artists" | "discoveryLineups">;

/** The playlist page: every festival with its artists, and only the artists that play somewhere. */
export function playlistCatalogue({ festivals, artists, discoveryLineups }: Catalogue) {
  const { artistSlugsByFestival, legacyFavoriteSlugs } = discoveryLineups;
  const playing = new Set(Object.values(artistSlugsByFestival).flat());
  return {
    festivals: pickFields(festivals, [
      "slug",
      "name",
      "editionYear",
      // Together these say whether the edition is paused.
      "officialUrl",
      "editionLifecycle",
    ]),
    artists: artists
      .filter(({ slug }) => playing.has(slug))
      .map(({ slug, name }) => ({ slug, name })),
    lineups: { artistSlugsByFestival, legacyFavoriteSlugs },
  };
}
export type PlaylistCatalogue = ReturnType<typeof playlistCatalogue>;
