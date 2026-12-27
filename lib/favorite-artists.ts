const prefix = "artist:";

export function favoriteArtistKey(slug: string) {
  return prefix + slug;
}

/** `legacySlugs` has the names of artists, and the keys of records that were joined into another artist. */
export function favoriteArtistSlug(key: string, legacySlugs: Readonly<Record<string, string>>) {
  if (Object.hasOwn(legacySlugs, key)) return legacySlugs[key];
  return key.startsWith(prefix) ? key.slice(prefix.length) : undefined;
}

/** Chosen artists under their present address, each of them once. */
export const presentArtistSlugs = (
  slugs: readonly string[],
  legacySlugs: Readonly<Record<string, string>>,
) => [...new Set(slugs.map((slug) => favoriteArtistSlug(favoriteArtistKey(slug), legacySlugs)!))];

export const isFavoriteArtistKey = (key: string) => key.startsWith(prefix);

type NamedArtist = { slug: string; name: string };

/** Returns a function that labels an artist. Artists with the same name also show their slug. */
export function artistLabels(artists: readonly NamedArtist[]) {
  const counts = new Map<string, number>();
  for (const { name } of artists) {
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return ({ name, slug }: NamedArtist) =>
    (counts.get(name.toLowerCase()) ?? 0) > 1 ? `${name} · ${slug}` : name;
}

/** Lists each favorite once. A key that fits no listed artist, or several, keeps its own name. */
export function namedFavorites<T extends NamedArtist>(
  keys: readonly string[],
  artists: readonly T[],
  legacySlugs: Readonly<Record<string, string>>,
) {
  const label = artistLabels(artists);
  const bySlug = new Map(artists.map((artist) => [artist.slug, artist]));
  const favorites = new Map<string, { key: string; name: string; artist?: T }>();
  for (const key of keys) {
    const slug = favoriteArtistSlug(key, legacySlugs);
    const artist = bySlug.get(slug ?? "");
    const name = artist ? label(artist) : (slug ?? key);
    favorites.set(slug === undefined ? key : favoriteArtistKey(slug), { key, name, artist });
  }
  return [...favorites.values()];
}

export function toggleFavoriteArtist(
  favorites: string[],
  slug: string,
  legacySlugs: Readonly<Record<string, string>>,
) {
  const others = favorites.filter((key) => favoriteArtistSlug(key, legacySlugs) !== slug);
  return others.length === favorites.length ? [...others, favoriteArtistKey(slug)] : others;
}
