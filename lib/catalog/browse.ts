import { availableFestivalMonths, festivalOverlapsMonth } from "../festival-dates.ts";
import { discoveryArtistChoices } from "../discovery-suggestions.ts";
import type { ArtistProfile } from "../domain/artist.ts";
import type { FestivalEdition } from "../domain/edition.ts";
import type { Festival } from "../domain/festival.ts";
import { plainLetters } from "../plain-letters.ts";
import { publicSeasonEditions, seasonYears } from "./seasons.ts";

export function hasArchiveRecords(editions: readonly FestivalEdition[]) {
  return editions.some(
    (edition) => edition.recordState === "archived" || edition.recordState === "tracking",
  );
}

export function festivalCountries(festivals: readonly Festival[]) {
  return [...Map.groupBy(festivals, ({ countryCode }) => countryCode)].map(([code, items]) => ({
    code,
    count: items.length,
  }));
}

export function festivalMonths(festivals: readonly Festival[]) {
  return availableFestivalMonths(festivals).map((month) => ({
    month,
    count: festivals.filter((festival) => festivalOverlapsMonth(festival, month)).length,
  }));
}

export function catalogueBrowse(
  festivals: readonly Festival[],
  editions: readonly FestivalEdition[],
) {
  const publicEditions = publicSeasonEditions(editions);
  return {
    countries: festivalCountries(festivals),
    months: festivalMonths(festivals),
    years: seasonYears(publicEditions),
    hasArchive: hasArchiveRecords(publicEditions),
  };
}

export type CatalogueBrowse = ReturnType<typeof catalogueBrowse>;

export const artistsPerPage = 60;
/** Every name that starts with no Latin letter, for example a digit. */
export const OTHER_LETTERS = "other";

function firstLetter(name: string) {
  const [first = ""] = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
  const letter = plainLetters[first]?.[0] ?? first;
  return /^[a-z]$/.test(letter) ? letter : OTHER_LETTERS;
}

export type ArtistSelection = { query?: string; letter?: string; page?: number };

/** One page of the artists. A search covers all letters and puts the closest names first. */
export function artistDirectory(
  artists: readonly ArtistProfile[],
  artistSlugsByFestival: Readonly<Record<string, readonly string[]>>,
  { query = "", letter, page = 1 }: ArtistSelection,
  locale: string,
) {
  const { compare } = new Intl.Collator(locale, { sensitivity: "base" });
  const byLetter = Map.groupBy(artists, ({ name }) => firstLetter(name));
  const letters = [...byLetter.keys()].sort(
    (a, b) => Number(a === OTHER_LETTERS) - Number(b === OTHER_LETTERS) || a.localeCompare(b, "en"),
  );
  const searched = query.trim();
  const chosen = !searched && letter && byLetter.has(letter) ? letter : undefined;
  const selected = searched
    ? discoveryArtistChoices(searched, artists, new Set(), locale)
    : (chosen ? byLetter.get(chosen)! : [...artists]).toSorted(
        (a, b) => compare(a.name, b.name) || a.slug.localeCompare(b.slug, "en"),
      );
  const pages = Math.max(1, Math.ceil(selected.length / artistsPerPage));
  const current = Math.min(Math.max(1, page), pages);
  const appearances = Map.groupBy(Object.values(artistSlugsByFestival).flat(), (slug) => slug);
  return {
    letters,
    query: searched,
    letter: chosen,
    total: selected.length,
    page: current,
    pages,
    artists: selected
      .slice((current - 1) * artistsPerPage, current * artistsPerPage)
      .map(({ name, slug }) => ({ name, slug, festivals: appearances.get(slug)?.length ?? 0 })),
  };
}

export type ArtistDirectory = ReturnType<typeof artistDirectory>;

/** The address of a part of the artist directory. The first page of a part has no number. */
export function artistDirectoryPath({ query, letter, page = 1 }: ArtistSelection) {
  const parameters = new URLSearchParams({
    ...(query && { q: query }),
    ...(letter && { letter }),
    ...(page > 1 && { page: String(page) }),
  });
  return parameters.size ? `/artists/?${parameters}` : "/artists/";
}
