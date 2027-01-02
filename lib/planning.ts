import { festivalArtistMatch } from "./discovery-artists.ts";
import type { Festival } from "./domain/festival.ts";
import {
  discoveryFavoriteSlugs,
  lineupsOfFestivals,
  type DiscoveryLineups,
} from "./discovery-sort.ts";
import { editionOnHiatus } from "./edition-lifecycle.ts";
import { festivalDateInterval } from "./festival-dates.ts";
import {
  distanceKm,
  festivalGenres,
  sharedGenres,
  type Coordinates,
} from "./festival-discovery.ts";
import { announcedArtists } from "./festival-lineup.ts";
import type { Language } from "./language-preference.ts";

export function festivalArtists(item: Festival) {
  return new Set(announcedArtists(item).map((artist) => artist.toLocaleLowerCase()));
}

export function lineupOverlap(items: Festival[]) {
  if (items.length < 2) return [];
  const [first, ...rest] = items.map(festivalArtists);
  return [...first].filter((artist) => rest.every((set) => set.has(artist))).sort();
}

const dayMs = 86_400_000;
const nearbyDays = 14;
const nearbyKm = 250;
const relatedLimit = 3;

export type RelatedFestival = Pick<
  Festival,
  "slug" | "name" | "editionYear" | "startDate" | "endDate" | "genres" | "coordinates"
> &
  Partial<Pick<Festival, "officialUrl" | "editionLifecycle">>;

function relatedCandidates(item: Festival, festivals: RelatedFestival[]) {
  if (editionOnHiatus(item) || item.editionYear === undefined) return [];
  return festivals.filter(
    (candidate) =>
      candidate.slug !== item.slug &&
      candidate.editionYear === item.editionYear &&
      !editionOnHiatus(candidate),
  );
}

/** What the browser needs for similarFestivals(). Only the browser knows the favourites, so it ranks. */
export function relatedFestivalData(
  item: Festival,
  festivals: RelatedFestival[],
  { artistSlugsByFestival, legacyFavoriteSlugs }: DiscoveryLineups,
) {
  const own = new Set(artistSlugsByFestival[item.slug]);
  const candidates = relatedCandidates(item, festivals).map((festival) => ({
    festival,
    shared: [...own].filter((slug) => artistSlugsByFestival[festival.slug]?.includes(slug)).length,
  }));
  // Shared acts rank first: when enough festivals have some, one with fewer is never listed.
  const needed =
    candidates.map(({ shared }) => shared).sort((a, b) => b - a)[relatedLimit - 1] ?? 0;
  const related = candidates.flatMap(({ festival, shared }) => (shared < needed ? [] : [festival]));
  return {
    festivals: related.map(
      ({ slug, name, editionYear, startDate, endDate, genres, coordinates }) => ({
        slug,
        name,
        editionYear,
        startDate,
        endDate,
        genres,
        coordinates,
      }),
    ),
    // Without the artist names: the ranking does not use them.
    discoveryLineups: lineupsOfFestivals([item, ...related], {
      artistSlugsByFestival,
      legacyFavoriteSlugs,
    }),
  };
}

export function similarFestivals(
  item: Festival,
  festivals: RelatedFestival[],
  options: {
    lineups?: DiscoveryLineups;
    favorites?: readonly string[];
    locale: string;
  },
  limit = relatedLimit,
) {
  const collator = new Intl.Collator(options.locale, { sensitivity: "base" });
  const artists = options.lineups?.artistSlugsByFestival[item.slug] ?? [];
  const genres = new Set(festivalGenres([item]));
  const favorites = [...discoveryFavoriteSlugs(options.favorites ?? [], options.lineups)];
  const dates = festivalDateInterval(item);
  return relatedCandidates(item, festivals)
    .map((festival) => {
      const matchCount = (slugs: readonly string[]) =>
        festivalArtistMatch(festival, slugs, options.lineups).matched.length;
      const candidateDates = festivalDateInterval(festival);
      const gapDays =
        dates && candidateDates
          ? Math.max(
              0,
              dates.start.valueOf() - candidateDates.end.valueOf(),
              candidateDates.start.valueOf() - dates.end.valueOf(),
            ) / dayMs
          : null;
      const distance =
        item.coordinates && festival.coordinates
          ? distanceKm(item.coordinates, festival.coordinates)
          : null;
      return {
        festival,
        shared: matchCount(artists),
        favoriteCount: matchCount(favorites),
        sharedGenres: sharedGenres(festival, genres),
        gapDays: gapDays !== null && gapDays <= nearbyDays ? gapDays : null,
        distance: distance !== null && distance <= nearbyKm ? distance : null,
      };
    })
    .filter(
      (match) =>
        match.shared ||
        match.favoriteCount ||
        match.sharedGenres.length ||
        (match.gapDays !== null && match.distance !== null),
    )
    .sort(
      (a, b) =>
        b.shared - a.shared ||
        b.favoriteCount - a.favoriteCount ||
        b.sharedGenres.length - a.sharedGenres.length ||
        (a.gapDays ?? Infinity) - (b.gapDays ?? Infinity) ||
        (a.distance ?? Infinity) - (b.distance ?? Infinity) ||
        collator.compare(a.festival.name, b.festival.name) ||
        a.festival.slug.localeCompare(b.festival.slug, "en"),
    )
    .slice(0, limit);
}

function calendarDates(item: CalendarEvent) {
  if (editionOnHiatus(item)) return null;
  const interval = festivalDateInterval(item);
  if (!interval) return null;
  const { start, end } = interval;
  end.setUTCDate(end.getUTCDate() + 1);
  // iCalendar DATE uses a four-digit year.
  if (end.getUTCFullYear() > 9999) return null;
  return {
    start: start.toISOString().slice(0, 10).replaceAll("-", ""),
    end: end.toISOString().slice(0, 10).replaceAll("-", ""),
  };
}

export function escapeIcs(value: string) {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replaceAll(/\r\n|\r|\n/g, "\\n");
}

export function isCalendarAttendance(value: unknown): boolean {
  return value === "going" || value === "maybe";
}

/** Scheduled calendar eligibility, not a mutation of canonical date facts. */
export function calendarEligible(item: CalendarEvent): boolean {
  return calendarDates(item) !== null;
}

type CalendarEvent = Pick<
  Festival,
  | "slug"
  | "editionYear"
  | "name"
  | "city"
  | "country"
  | "officialUrl"
  | "startDate"
  | "endDate"
  | "editionLifecycle"
> & {
  countryCode?: string;
  calendarId?: string;
  calendarUpdatedAt?: string;
  updatedAt?: string;
};

function foldCalendarLine(line: string) {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const character of line) {
    const nextBytes = encoder.encode(character).length;
    if (bytes + nextBytes > 75) {
      parts.push(part);
      part = " ";
      bytes = 1;
    }
    part += character;
    bytes += nextBytes;
  }
  return [...parts, part].join("\r\n");
}

function calendarStamp(value: string | undefined, generatedAt: Date) {
  const date = value ? new Date(value) : generatedAt;
  const iso = Number.isNaN(date.getTime()) ? generatedAt.toISOString() : date.toISOString();
  return iso.replace(/[-:]|\.\d{3}/g, "");
}

/** The country follows the page language; the subscription feed has none and keeps the stored name. */
function calendarLocation(language?: Language) {
  const regions =
    language && new Intl.DisplayNames([language], { type: "region", fallback: "none" });
  return ({ city, country, countryCode }: CalendarEvent) => {
    const localized = regions && countryCode && regions.of(countryCode);
    return [city, localized || country].filter(Boolean).join(", ");
  };
}

const officialInformation = {
  en: "Official information",
  de: "Offizielle Informationen",
  ru: "Официальная информация",
};
const calendarDetails = ({ officialUrl }: CalendarEvent, language: Language = "en") =>
  `${officialInformation[language]}: ${officialUrl}`;

export function calendarFile(
  items: readonly CalendarEvent[],
  language?: Language,
  generatedAt = new Date(),
) {
  const locationOf = calendarLocation(language);
  const events = items.flatMap((item) => {
    const dates = calendarDates(item);
    if (!dates) return [];
    const modifiedAt = item.calendarUpdatedAt;
    const year = item.editionYear;
    const edition =
      year && Number.isInteger(year) && year >= 1000 && year <= 9999 ? year : "unknown-edition";
    return [
      "BEGIN:VEVENT",
      `UID:${item.calendarId ?? `${item.slug}-${edition}`}@festival-radar`,
      `DTSTAMP:${calendarStamp(item.calendarUpdatedAt ?? item.updatedAt, generatedAt)}`,
      ...(modifiedAt && Number.isFinite(Date.parse(modifiedAt))
        ? [`LAST-MODIFIED:${calendarStamp(modifiedAt, generatedAt)}`]
        : []),
      `DTSTART;VALUE=DATE:${dates.start}`,
      `DTEND;VALUE=DATE:${dates.end}`,
      `SUMMARY:${escapeIcs(item.name)}`,
      `LOCATION:${escapeIcs(locationOf(item))}`,
      `DESCRIPTION:${escapeIcs(calendarDetails(item, language))}`,
      `URL:${item.officialUrl.replace(/\r|\n/g, "")}`,
      "END:VEVENT",
    ];
  });
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "PRODID:-//Loud Weekend//European Festivals//EN",
    ...events,
    "END:VCALENDAR",
    "",
  ]
    .map(foldCalendarLine)
    .join("\r\n");
}

export function calendarUrls(item: CalendarEvent, language?: Language) {
  const range = calendarDates(item);
  if (!range) return null;
  const dates = `${range.start}/${range.end}`;
  const query = new URLSearchParams({
    action: "TEMPLATE",
    text: item.name,
    dates,
    details: calendarDetails(item, language),
    location: calendarLocation(language)(item),
  });
  return {
    google: `https://calendar.google.com/calendar/render?${query}`,
    ics: `data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile([item], language))}`,
    apple: `data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile([item], language))}`,
  };
}

/** External navigation only; never substitute discovery/city coordinates for a reviewed venue. */
export function festivalDirections(
  item: Pick<Festival, "slug" | "editionYear" | "officialUrl" | "editionLifecycle" | "venue">,
  origin?: Coordinates,
  venueAddress?: string,
) {
  const valid = (point: Coordinates) =>
    Number.isFinite(point.latitude) &&
    Math.abs(point.latitude) <= 90 &&
    Number.isFinite(point.longitude) &&
    Math.abs(point.longitude) <= 180;
  if (!origin || !valid(origin) || editionOnHiatus(item)) return null;
  const venue = item.venue;
  const destination =
    venue && valid(venue) ? `${venue.latitude},${venue.longitude}` : venueAddress?.trim();
  if (!destination) return null;
  const query = new URLSearchParams({
    api: "1",
    origin: `${origin.latitude},${origin.longitude}`,
    destination,
  });
  return `https://www.google.com/maps/dir/?${query}`;
}
