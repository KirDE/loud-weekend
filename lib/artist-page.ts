import type { Metadata } from "next";
import { cache } from "react";
import { socialPreviewMetadata } from "./social-preview";
import { readArtistMedia } from "./catalog/artist-media";
import { readArtistRepertoire } from "./catalog/artist-repertoire";
import { readArtistSetlists } from "./catalog/artist-setlists";
import { getCatalog } from "./catalog/repository";
import { sharedSeasonYear } from "./catalog/seasons";
import { favoriteArtistKey } from "./favorite-artists";
import { editionOnHiatus } from "./edition-lifecycle";
import { leadingNames } from "./festival-count";
import { festivalDateInterval, festivalEnded } from "./festival-dates";
import { isCancelledAct } from "./festival-lineup";
import type { FestivalEdition } from "./domain/edition";
import type { Festival } from "./domain/festival";
import type { Language } from "./language-preference";

const phrases = {
  en: {
    title: "festival appearances",
    appearances: "Announced festival appearances",
    fallback: "Explore this artist on Loud Weekend.",
  },
  de: {
    title: "Festivalauftritte",
    appearances: "Angekündigte Festivalauftritte",
    fallback: "Entdecke diesen Act auf Loud Weekend.",
  },
  ru: {
    title: "выступления на фестивалях",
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
  // Only what the page shows: a whole edition would also send its lineup to the browser.
  const shown = (festival: Festival | FestivalEdition) => ({
    slug: festival.slug,
    name: festival.name,
    editionYear: festival.editionYear,
    country: festival.country,
    countryCode: festival.countryCode,
    city: festival.city,
    startDate: festival.startDate,
    endDate: festival.endDate,
    cancelled: isCancelledAct(festival.lineupDays, artist.slug),
  });
  const appearances = current
    .filter((festival) => !festivalEnded(festival, today))
    .map((festival) => ({
      ...shown(festival),
      editionLifecycle: festival.editionLifecycle,
      officialUrl: festival.officialUrl,
      venue: festival.venue,
      ticketStatus: festival.ticketStatus,
      ticketsUrl: festival.ticketsUrl,
      ticketOffers: festival.ticketOffers,
    }));
  const pastAppearances = [
    ...current.filter((festival) => festivalEnded(festival, today)),
    ...(catalog.pastAppearances[slug] ?? []),
  ].map(shown);
  const [media, repertoire, liveSets, former] = await Promise.all([
    readArtistMedia(slug),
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
    artist: { ...artist, media, repertoire, liveSets },
    appearances,
    pastAppearances,
    legacySlugs,
  };
});

/** The addresses of the records that were joined into this artist. */
async function formerSlugs(slug: string) {
  const { database } = await import("./database");
  const rows = await database.orm.public.FormerArtist.where((former) =>
    former.artist.some({ slug }),
  )
    .select("slug")
    .all();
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

type MetadataAppearance = Pick<
  Festival,
  "name" | "editionYear" | "startDate" | "endDate" | "city"
> & { cancelled?: boolean };

/** The earliest first, with place and dates: "Hellfest (Clisson, Jun 17 – 20, 2027)". */
function describeAppearances(appearances: readonly MetadataAppearance[], language: Language) {
  const formatter = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeZone: "UTC" });
  const described = appearances.map((festival) => {
    const { name, editionYear, city } = festival;
    const interval = festivalDateInterval(festival);
    const dates = interval && formatter.formatRange(interval.start, interval.end);
    const details = [city, dates].filter(Boolean).join(", ");
    const title = editionYear && !dates ? `${name} ${editionYear}` : name;
    return {
      start: interval?.start.getTime() ?? Infinity,
      text: details ? `${title} (${details})` : title,
    };
  });
  // Festivals without dates come last.
  const byDate = described.toSorted((a, b) => (a.start < b.start ? -1 : Number(a.start > b.start)));
  return [...new Set(byDate.map(({ text }) => text))];
}

export function artistMetadata(
  artist: { slug: string; name: string; genres?: readonly string[] },
  appearances: readonly MetadataAppearance[],
  language: Language,
): Metadata {
  const t = phrases[language];
  const canonical = `/artists/${artist.slug}/`;
  const confirmed = appearances.filter(({ cancelled }) => !cancelled);
  const names = describeAppearances(confirmed, language);
  const facts = [
    names.length && `${t.appearances}: ${leadingNames(language, names)}`,
    artist.genres?.slice(0, 3).join(", "),
  ].filter(Boolean);
  const title = [t.title, sharedSeasonYear(confirmed)].filter(Boolean).join(" ");
  return {
    ...socialPreviewMetadata({ kind: "artists", ...artist }, canonical, language),
    title: names.length ? `${artist.name}: ${title}` : artist.name,
    description: facts.length
      ? `${artist.name} · ${facts.join(" · ")}.`
      : `${artist.name} · ${t.fallback}`,
    alternates: { canonical },
  };
}
