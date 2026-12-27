import type { Metadata } from "next";
import { cache } from "react";
import { localizedAlternates } from "./seo";
import { socialPreviewMetadata } from "./social-preview";
import { readArtistRepertoire } from "./catalog/artist-repertoire";
import { readArtistSetlists } from "./catalog/artist-setlists";
import { getCatalog } from "./catalog/repository";
import { favoriteArtistKey } from "./favorite-artists";
import { editionOnHiatus } from "./edition-lifecycle";
import { leadingNames } from "./festival-count";
import { festivalEnded } from "./festival-dates";
import { isCancelledAct } from "./festival-lineup";
import type { Festival } from "./domain/festival";
import type { Language } from "./language-preference";

const phrases = {
  en: {
    appearances: "Announced festival appearances",
    fallback: "Explore this artist on Loud Weekend.",
  },
  de: {
    appearances: "Angekündigte Festivalauftritte",
    fallback: "Entdecke diesen Act auf Loud Weekend.",
  },
  ru: {
    appearances: "Объявленные выступления на фестивалях",
    fallback: "Узнайте об артисте на Loud Weekend.",
  },
};

export const readArtistPage = cache(async (slug: string) => {
  const catalog = await getCatalog();
  const { festivals, discoveryLineups } = catalog;
  const artist = [...catalog.artists, ...catalog.pastArtists].find((item) => item.slug === slug);
  if (!artist) return null;
  const current = festivals.filter(
    (festival) =>
      !editionOnHiatus(festival) &&
      discoveryLineups.artistSlugsByFestival[festival.slug]?.includes(artist.slug),
  );
  const today = new Date().toISOString().slice(0, 10);
  const appearances = current
    .filter((festival) => !festivalEnded(festival, today))
    .map(({ lineupDays, ...festival }) => ({
      ...festival,
      cancelled: isCancelledAct(lineupDays, artist.slug),
    }));
  // Only what the page shows: a whole edition would also send its lineup to the browser.
  const pastAppearances = [
    ...current.filter((festival) => festivalEnded(festival, today)),
    ...(catalog.pastAppearances[slug] ?? []),
  ].map(({ slug, name, editionYear, countryCode, city, startDate, lineupDays }) => ({
    slug,
    name,
    editionYear,
    countryCode,
    city,
    startDate,
    cancelled: isCancelledAct(lineupDays, artist.slug),
  }));
  const [repertoire, liveSets, former] = await Promise.all([
    readArtistRepertoire(slug),
    readArtistSetlists(slug),
    formerSlugs(slug),
  ]);
  // Discovery knows only acts of current editions. A favourite of a past act also keeps its old address.
  const legacySlugs = Object.fromEntries([
    ...Object.entries(discoveryLineups.legacyFavoriteSlugs).filter(([, owner]) => owner === slug),
    ...former.map((address) => [favoriteArtistKey(address), slug]),
  ]);
  return {
    artist: { ...artist, repertoire, liveSets },
    appearances,
    pastAppearances,
    legacySlugs,
  };
});

/** The addresses of the records that were joined into this artist. */
async function formerSlugs(slug: string) {
  const { db } = await import("./db");
  const rows = await db.formerArtist.findMany({
    where: { artist: { slug } },
    select: { slug: true },
  });
  return rows.map((former) => former.slug);
}

/** The present address of a record that was joined into another artist. */
export async function joinedArtistPath(slug: string) {
  const { db } = await import("./db");
  const former = await db.formerArtist.findUnique({
    where: { slug },
    select: { artist: { select: { slug: true } } },
  });
  return former && (await readArtistPage(former.artist.slug))
    ? `/artists/${former.artist.slug}/`
    : null;
}

export function artistMetadata(
  artist: { slug: string; name: string },
  appearances: readonly (Pick<Festival, "name" | "editionYear"> & { cancelled?: boolean })[],
  language?: Language,
): Metadata {
  const locale = language ?? "en";
  const t = phrases[locale];
  const path = `/artists/${artist.slug}/`;
  const names = [
    ...new Set(
      appearances
        .filter(({ cancelled }) => !cancelled)
        .map(({ name, editionYear }) => (editionYear ? `${name} ${editionYear}` : name)),
    ),
  ].sort((a, b) => a.localeCompare(b, locale));
  const description = names.length
    ? `${artist.name} · ${t.appearances}: ${leadingNames(locale, names)}.`
    : `${artist.name} · ${t.fallback}`;
  const canonical = language ? `/${language}${path}` : path;
  return {
    ...socialPreviewMetadata({ kind: "artists", ...artist }, canonical, locale),
    title: artist.name,
    description,
    alternates: {
      canonical,
      languages: localizedAlternates(path),
    },
  };
}
