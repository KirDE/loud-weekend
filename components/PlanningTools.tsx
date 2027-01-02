"use client";

import Link from "./CatalogLink";
import type { Festival, PublicArrivalFact } from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import type { DiscoveryLineups } from "@/lib/discovery-sort";
import {
  calendarUrls,
  similarFestivals,
  festivalDirections,
  type RelatedFestival,
} from "@/lib/planning";
import { discoveryOrigins } from "@/lib/discovery-preferences";
import { useLocalPlanner } from "./LocalPlanner";
import { FestivalArrival } from "./FestivalArrival";
import { useLanguage, type Language } from "./LanguageProvider";

const copy: Record<
  Language,
  {
    calendar: string;
    download: string;
    apple: string;
    travel: string;
    venueMap: string;
    cityMap: string;
    directions: string;
    shared: (count: number) => string;
  }
> = {
  en: {
    calendar: "Calendar",
    download: "Download .ics",
    apple: "Add to Apple Calendar",
    travel: "Venue and arrival",
    venueMap: "Find the venue on OpenStreetMap ↗",
    cityMap: "Find the city on OpenStreetMap ↗",
    directions: "Directions from",
    shared: (count) => `${count} shared act${count === 1 ? "" : "s"}`,
  },
  de: {
    calendar: "Kalender",
    download: ".ics herunterladen",
    apple: "Zu Apple Kalender hinzufügen",
    travel: "Veranstaltungsort und Anreise",
    venueMap: "Festivalgelände auf OpenStreetMap suchen ↗",
    cityMap: "Stadt auf OpenStreetMap suchen ↗",
    directions: "Route ab",
    shared: (count) => `${count} gemeinsame Künstler`,
  },
  ru: {
    calendar: "Календарь",
    download: "Скачать .ics",
    apple: "Добавить в Apple Calendar",
    travel: "Место проведения и проезд",
    venueMap: "Найти площадку на OpenStreetMap ↗",
    cityMap: "Найти город на OpenStreetMap ↗",
    directions: "Маршрут из",
    shared: (count) => `Общих артистов: ${count}`,
  },
};

const relatedCopy = {
  en: {
    title: "Related festivals",
    favorite: "Favorite acts",
    genres: "Shared genres",
    overlap: "Dates overlap",
    consecutive: "No day between the festivals",
    nearby: "Days between festivals",
    straightLine: "Straight-line distance",
  },
  de: {
    title: "Verwandte Festivals",
    favorite: "Lieblingskünstler",
    genres: "Gemeinsame Genres",
    overlap: "Termine überschneiden sich",
    consecutive: "Kein Tag zwischen den Festivals",
    nearby: "Tage zwischen den Festivals",
    straightLine: "Luftlinie",
  },
  ru: {
    title: "Связанные фестивали",
    favorite: "Избранные исполнители",
    genres: "Общие жанры",
    overlap: "Даты пересекаются",
    consecutive: "Между фестивалями нет ни одного дня",
    nearby: "Дней между фестивалями",
    straightLine: "Расстояние по прямой",
  },
};

export function useSavedDirectionsOrigin() {
  const { t } = useLanguage();
  const planner = useLocalPlanner();
  return planner.ready
    ? {
        ...(planner.savedFilters.customOrigin ??
          discoveryOrigins[planner.savedFilters.origin].coordinates),
        label:
          planner.savedFilters.customOrigin?.name ?? t(`origin_${planner.savedFilters.origin}`),
      }
    : undefined;
}

export function FestivalCalendar({ item }: { item: Parameters<typeof calendarUrls>[0] }) {
  const { language } = useLanguage();
  const t = copy[language];
  const calendar = calendarUrls(item, language);
  if (!calendar) return null;
  const yearSuffix = item.editionYear ? `-${item.editionYear}` : "";
  return (
    <section id="calendar" aria-labelledby="calendar-heading">
      <h2 id="calendar-heading">{t.calendar}</h2>
      <p className="planningActions">
        <a href={calendar.ics} download={`${item.slug}${yearSuffix}.ics`}>
          {t.download}
        </a>
        <a href={calendar.google} target="_blank" rel="noreferrer">
          Google Calendar ↗
        </a>
        <a href={calendar.apple} download={`${item.slug}-apple-calendar${yearSuffix}.ics`}>
          {t.apple}
        </a>
      </p>
    </section>
  );
}

type Place = Pick<Festival, "city" | "country"> & Parameters<typeof festivalDirections>[0];
type ArrivalFacts = readonly PublicArrivalFact[];

const venueAddress = (facts: ArrivalFacts) =>
  facts.find((fact) => fact.kind === "venue")?.description.en;

/** The reviewed venue, its address or the city. */
export function festivalMap(item: Place, facts: ArrivalFacts) {
  const hiatus = editionOnHiatus(item);
  const venue = hiatus ? undefined : item.venue;
  const address = hiatus ? undefined : venueAddress(facts)?.trim();
  const location = address || (item.city?.trim() && `${item.city.trim()}, ${item.country}`);
  const root = "https://www.openstreetmap.org";
  const label = venue || address ? ("venueMap" as const) : ("cityMap" as const);
  if (venue) {
    const { latitude, longitude } = venue;
    const marker = `mlat=${latitude}&mlon=${longitude}#map=17/${latitude}/${longitude}`;
    return { label, href: `${root}/?${marker}` };
  }
  return location ? { label, href: `${root}/search?query=${encodeURIComponent(location)}` } : null;
}

export function FestivalTravel({
  item,
  facts,
  map,
  origin,
}: {
  item: Place;
  facts: ArrivalFacts;
  map: ReturnType<typeof festivalMap>;
  origin?: { latitude: number; longitude: number; label: string };
}) {
  const { language } = useLanguage();
  const t = copy[language];
  if (!facts.length && !map) return null;
  const directions = festivalDirections(item, origin, venueAddress(facts));
  return (
    <section id="travel" className="sourceNote" aria-labelledby="travel-heading">
      <h2 id="travel-heading">{t.travel}</h2>
      <FestivalArrival facts={facts} />
      {map && (
        <p className="planningActions">
          {directions && (
            <a href={directions} target="_blank" rel="noreferrer">
              {t.directions} {origin!.label} (Google Maps) ↗
            </a>
          )}
          <a href={map.href} target="_blank" rel="noreferrer">
            {t[map.label]}
          </a>
        </p>
      )}
    </section>
  );
}

export function RelatedFestivals({
  item,
  festivals,
  discoveryLineups,
  favorites,
}: {
  item: Festival;
  festivals: RelatedFestival[];
  discoveryLineups?: DiscoveryLineups;
  favorites?: readonly string[];
}) {
  const { language, locale } = useLanguage();
  const t = copy[language];
  const reasons = relatedCopy[language];
  const numbers = new Intl.NumberFormat(locale);
  const kilometers = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "kilometer",
    unitDisplay: "short",
  });
  const similar = similarFestivals(item, festivals, {
    lineups: discoveryLineups,
    favorites,
    locale,
  });
  if (!similar.length) return null;
  return (
    <section className="recommendations" aria-labelledby="related-heading">
      <h2 id="related-heading">{reasons.title}</h2>
      <ul>
        {similar.map(({ festival, shared, favoriteCount, sharedGenres, gapDays, distance }) => (
          <li key={festival.slug}>
            <Link
              href={`/festivals/${festival.slug}/${festival.editionYear ? `${festival.editionYear}/` : ""}`}
            >
              <strong>{festival.name}</strong>
              <span>
                {[
                  shared > 0 ? t.shared(shared) : null,
                  favoriteCount > 0
                    ? `${reasons.favorite}: ${numbers.format(favoriteCount)}`
                    : null,
                  sharedGenres.length ? `${reasons.genres}: ${sharedGenres.join(", ")}` : null,
                  // gapDays is the difference of two dates, so one day fewer lies between them.
                  gapDays === 0
                    ? reasons.overlap
                    : gapDays === 1
                      ? reasons.consecutive
                      : gapDays !== null
                        ? `${reasons.nearby}: ${numbers.format(gapDays - 1)}`
                        : null,
                  distance !== null
                    ? `${reasons.straightLine}: ${kilometers.format(distance)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
