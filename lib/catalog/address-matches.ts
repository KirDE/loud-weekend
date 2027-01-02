import { closeToAddress } from "../discovery-suggestions.ts";
import type { CatalogSnapshot } from "./repository.ts";
import { publicSeasonEditions } from "./seasons.ts";

export type AddressMatch = { name: string; href: string };

/** Existing pages that an unknown festival or artist address may have meant. */
export function addressMatches(
  kind: "artists" | "festivals",
  slug: string,
  { artists, pastArtists, editions }: Pick<CatalogSnapshot, "artists" | "pastArtists" | "editions">,
): AddressMatch[] {
  if (kind === "artists")
    return closeToAddress(slug, [...artists, ...pastArtists]).map((artist) => ({
      name: artist.name,
      href: `/artists/${artist.slug}/`,
    }));
  // Editions are sorted by year: a festival keeps its current edition, otherwise its latest one.
  const known = publicSeasonEditions(editions);
  const current = known.filter(({ recordState }) => recordState === "current");
  const festivals = new Map([...known, ...current].map((edition) => [edition.slug, edition]));
  // An address with the year of an edition is still an address of its festival.
  return closeToAddress(slug.replace(/-\d{4}$/, ""), [...festivals.values()]).map((edition) => ({
    name: `${edition.name} ${edition.editionYear}`,
    href: `/festivals/${edition.slug}/${edition.editionYear}/`,
  }));
}
