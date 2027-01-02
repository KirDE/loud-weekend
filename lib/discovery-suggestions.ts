import type { Festival } from "./domain/festival.ts";
import type { DiscoveryLineups } from "./discovery-sort.ts";
import { announcedArtists } from "./festival-lineup.ts";
import { plainLetters } from "./plain-letters.ts";

export type SuggestionArtist = { slug: string; name: string; aliases: readonly string[] };
export type SearchSuggestion = {
  id: string;
  label: string;
  detail?: string;
  href?: string;
  value?: string;
};

function normalized(value: string) {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\P{ASCII}/gu, (letter) => plainLetters[letter] ?? letter)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function oneEdit(left: string, right: string) {
  if (Math.abs(left.length - right.length) > 1) return false;
  const shorter = left.length <= right.length ? left : right;
  const longer = left.length <= right.length ? right : left;
  let index = 0;
  while (index < shorter.length && shorter[index] === longer[index]) index++;
  if (shorter.length !== longer.length) return shorter.slice(index) === longer.slice(index + 1);
  return (
    shorter.slice(index + 1) === longer.slice(index + 1) ||
    (shorter[index] === longer[index + 1] &&
      shorter[index + 1] === longer[index] &&
      shorter.slice(index + 2) === longer.slice(index + 2))
  );
}

function score(needle: string, haystack: string, allowTypo = true) {
  if (!haystack) return Infinity;
  if (needle === haystack) return 0;
  if (haystack.startsWith(needle)) return 1;
  if (haystack.includes(needle)) return 2;
  if (allowTypo && needle.length >= 4 && oneEdit(needle, haystack)) return 3;
  return Infinity;
}

function rankedMatches<T extends { terms: readonly string[] }>(
  needle: string,
  entries: readonly T[],
) {
  const hits = entries.flatMap((entry) => {
    const rank = Math.min(...entry.terms.map((term) => score(needle, term, needle.length <= 80)));
    return Number.isFinite(rank) ? [{ entry, rank }] : [];
  });
  // A typo match is a fallback, not a near-name result alongside literal matches.
  return hits.some(({ rank }) => rank < 3) ? hits.filter(({ rank }) => rank < 3) : hits;
}

// The searches run on every render, so each artist keeps the normalized names.
const termsByArtistObject = new WeakMap<SuggestionArtist, readonly string[]>();

function artistTerms(artist: SuggestionArtist) {
  let terms = termsByArtistObject.get(artist);
  if (!terms) {
    terms = [artist.name, ...artist.aliases].map(normalized);
    termsByArtistObject.set(artist, terms);
  }
  return terms;
}

export function discoveryFestivalSearchIndex(
  festivals: readonly Festival[],
  artists: readonly SuggestionArtist[],
  lineups?: DiscoveryLineups,
) {
  const termsByArtist = new Map(artists.map((artist) => [artist.slug, artistTerms(artist)]));
  return festivals.map((festival) => {
    const roster = announcedArtists(festival);
    // Alias lookup is identity-based. A matching display name never confers another artist's aliases.
    const canonicalTerms = roster.length
      ? (lineups?.artistSlugsByFestival[festival.slug] ?? []).flatMap(
          (slug) => termsByArtist.get(slug) ?? [],
        )
      : [];
    return {
      slug: festival.slug,
      terms: [
        ...[festival.name, festival.city ?? "", festival.country, ...roster].map(normalized),
        ...canonicalTerms,
      ],
    };
  });
}

export function matchingDiscoveryFestivalSlugs(
  query: string,
  index: ReturnType<typeof discoveryFestivalSearchIndex>,
) {
  const needle = normalized(query);
  if (!query.trim()) return new Set(index.map(({ slug }) => slug));
  if (!needle) return new Set<string>();
  return new Set(rankedMatches(needle, index).map(({ entry }) => entry.slug));
}

// An empty query offers the favorites. A search lists favorites first, then the closest matches.
export function discoveryArtistChoices<T extends SuggestionArtist>(
  query: string,
  artists: readonly T[],
  favorites: ReadonlySet<string>,
  locale: string,
) {
  const needle = normalized(query);
  let hits: { entry: T; rank: number }[] = [];
  if (needle) {
    const entries = artists.map((artist) => ({ ...artist, terms: artistTerms(artist) }));
    hits = rankedMatches(needle, entries);
  } else if (!query.trim()) {
    hits = artists.filter(({ slug }) => favorites.has(slug)).map((entry) => ({ entry, rank: 0 }));
  }
  return hits
    .sort(
      (a, b) =>
        Number(favorites.has(b.entry.slug)) - Number(favorites.has(a.entry.slug)) ||
        a.rank - b.rank ||
        a.entry.name.localeCompare(b.entry.name, locale) ||
        a.entry.slug.localeCompare(b.entry.slug, "en"),
    )
    .map(({ entry }) => entry);
}

/** The records whose name fits the search, in their own order. An empty search keeps all. */
export function recordsByName<T extends { name: string }>(query: string, records: readonly T[]) {
  if (!query.trim()) return records;
  const needle = normalized(query);
  if (!needle) return [];
  const entries = records.map((record) => ({ record, terms: [normalized(record.name)] }));
  return rankedMatches(needle, entries).map(({ entry }) => entry.record);
}

/** The records whose slug, name or alias is close to an address that does not exist. */
export function closeToAddress<
  T extends { slug: string; name: string; aliases?: readonly string[] },
>(address: string, records: readonly T[]): T[] {
  const needle = normalized(address);
  if (needle.length < 2 || needle.length > 80) return [];
  const entries = records.map((record) => ({
    record,
    terms: [record.slug, record.name, ...(record.aliases ?? [])].map(normalized),
  }));
  return rankedMatches(needle, entries)
    .sort((a, b) => a.rank - b.rank || a.entry.record.slug.localeCompare(b.entry.record.slug, "en"))
    .slice(0, 4)
    .map(({ entry }) => entry.record);
}

export function discoverySuggestionIndex(
  festivals: readonly Festival[],
  artists: readonly SuggestionArtist[],
) {
  const uniqueCities = new Map<string, SearchSuggestion>();
  for (const festival of festivals) {
    if (!festival.city) continue;
    const id = `${festival.countryCode}:${normalized(festival.city)}`;
    uniqueCities.set(id, {
      id,
      label: festival.city,
      detail: festival.countryCode,
      value: festival.city,
    });
  }
  const index = {
    artists: artists.map((artist) => ({
      suggestion: { id: artist.slug, label: artist.name, href: `/artists/${artist.slug}/` },
      terms: artistTerms(artist),
    })),
    festivals: festivals.map(({ slug, name, countryCode, editionYear }) => ({
      suggestion: {
        id: slug,
        label: name,
        detail: countryCode,
        href: editionYear ? `/festivals/${slug}/${editionYear}/` : `/festivals/${slug}/`,
      },
      terms: [normalized(name)],
    })),
    cities: [...uniqueCities.values()].map((suggestion) => ({
      suggestion,
      terms: [normalized(suggestion.label)],
    })),
  };
  return index;
}

export function discoverySuggestions(
  query: string,
  index: ReturnType<typeof discoverySuggestionIndex>,
  locale: string,
) {
  const needle = normalized(query);
  const collator = new Intl.Collator(locale, { sensitivity: "base" });
  const top = (entries: readonly { suggestion: SearchSuggestion; terms: readonly string[] }[]) => {
    if (needle.length < 2 || needle.length > 80) return [];
    return rankedMatches(needle, entries)
      .map(({ entry, rank }) => ({ suggestion: entry.suggestion, rank }))
      .sort(
        (a, b) =>
          a.rank - b.rank ||
          collator.compare(a.suggestion.label, b.suggestion.label) ||
          a.suggestion.id.localeCompare(b.suggestion.id, "en"),
      )
      .slice(0, 4)
      .map(({ suggestion }) => suggestion);
  };
  return {
    artists: top(index.artists),
    festivals: top(index.festivals),
    cities: top(index.cities),
  };
}
