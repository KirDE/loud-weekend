import type { Database } from "../database.ts";
import { listValues } from "../database-values.ts";
import type { AliasArtist } from "./artist-aliases.ts";
import { artistSlug, artistWords } from "./artist-slug.ts";

/** Names with one key differ at most in accents, punctuation, spaces, "&" or "and", and the form of "featuring". */
const nearKey = (slug: string) =>
  slug
    .replace(/-and(?=-)/g, "")
    .replace(/-(?:featuring|ft)(?=-)/g, "-feat")
    .replaceAll("-", "");

/**
 * Artists that a name may mean. A near match only asks for review: it never proves identity.
 * An artist also owns its stored address, which can be older than the present slug rule.
 */
export function nearArtistIndex<T extends Omit<AliasArtist, "id">>(artists: readonly T[]) {
  const index = new Map<string, Set<T>>();
  const add = (artist: T) => {
    for (const slug of [
      artist.slug,
      ...[artist.name, ...listValues(artist.aliases)].map(artistSlug),
    ]) {
      const key = nearKey(slug);
      index.set(key, (index.get(key) ?? new Set()).add(artist));
    }
  };
  artists.forEach(add);
  const near = (name: string) => {
    const slug = artistSlug(name);
    return slug ? [...(index.get(nearKey(slug)) ?? [])] : [];
  };
  return Object.assign(near, { add });
}

/** The number of typing errors between two words. Two exchanged neighbours are one error. */
function typingErrors(left: string[], right: string[]) {
  let before: number[] = [];
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (const [i, letter] of left.entries()) {
    const next = [i + 1];
    for (const [j, other] of right.entries()) {
      const exchanged = i && j && letter === right[j - 1] && other === left[i - 1];
      next.push(
        Math.min(
          next[j] + 1,
          row[j + 1] + 1,
          row[j] + (letter === other ? 0 : 1),
          exchanged ? before[j - 1] + 1 : Infinity,
        ),
      );
    }
    [before, row] = [row, next];
  }
  return row[right.length];
}

/** A wider guess for two names of one bill: a typing error, or one name that contains the other. */
export function maySpellOneAct(left: string, right: string) {
  const [short, long] = [left, right]
    // Not the address: for a name without a Latin letter it is a hash.
    .map((name) => nearKey(artistWords(name)) || name.toLowerCase())
    .sort((a, b) => a.length - b.length);
  if (long.includes(short)) return true;
  const letters = [...short];
  return typingErrors(letters, [...long]) <= Math.ceil(letters.length / 6);
}

export function nearNameReason(name: string, artists: readonly { name: string }[]) {
  const known = artists.map((artist) => `"${artist.name}"`).join(", ");
  return `Artist name "${name}" nearly matches ${known}`;
}

/** Read-only list of the stored artists whose names nearly match, each with its editions. */
export async function readNearArtists(database: Database) {
  const rows = await database.orm.public.Artist.select("slug", "name", "aliases")
    .include("appearances", (entry) =>
      entry
        .select("editionId")
        .include("edition", (edition) =>
          edition.select("year").include("festival", (festival) => festival.select("slug")),
        ),
    )
    .orderBy((artist) => artist.slug.asc())
    .all();
  const artists = rows.map((row) => ({ ...row, aliases: listValues(row.aliases) }));
  const near = nearArtistIndex(artists);
  const groups = artists
    .flatMap(({ name, aliases }) => [name, ...aliases].map(near))
    .filter((group) => group.length > 1);
  const unique = new Map(groups.map((group) => [group.map(({ slug }) => slug).join(), group]));
  return [...unique.values()].map((group) =>
    group.map(({ appearances, ...artist }) => ({
      ...artist,
      editions: appearances
        .map(({ edition }) => `${edition!.festival!.slug} ${edition!.year}`)
        .sort(),
    })),
  );
}
