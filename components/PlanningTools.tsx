"use client";

import Link from "./CatalogLink";
import type { Festival } from "@/lib/domain/festival";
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
import { StageTimetable } from "./StageTimetable";
import { useLanguage, translate, type Language } from "./LanguageProvider";

const copy: Record<
  Language,
  {
    eyebrow: string;
    calendar: string;
    download: string;
    apple: string;
    pending: string;
    venueMap: string;
    cityMap: string;
    directions: string;
    shared: (count: number) => string;
  }
> = {
  en: {
    eyebrow: "PLAN THE TRIP",
    calendar: "Calendar & map",
    download: "Download .ics",
    apple: "Add to Apple Calendar",
    pending: "Calendar export unlocks when the dates are known.",
    venueMap: "Find the venue on OpenStreetMap ↗",
    cityMap: "Find the city on OpenStreetMap ↗",
    directions: "Directions from",
    shared: (count) => `${count} shared act${count === 1 ? "" : "s"}`,
  },
  de: {
    eyebrow: "REISE PLANEN",
    calendar: "Kalender & Karte",
    download: ".ics herunterladen",
    apple: "Zu Apple Kalender hinzufügen",
    pending: "Der Kalenderexport ist verfügbar, sobald die Termine bekannt sind.",
    venueMap: "Festivalgelände auf OpenStreetMap suchen ↗",
    cityMap: "Stadt auf OpenStreetMap suchen ↗",
    directions: "Route ab",
    shared: (count) => `${count} gemeinsame Künstler`,
  },
  ru: {
    eyebrow: "ПЛАНИРОВАНИЕ ПОЕЗДКИ",
    calendar: "Календарь и карта",
    download: "Скачать .ics",
    apple: "Добавить в Apple Calendar",
    pending: "Экспорт в календарь появится, когда даты станут известны.",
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

export function FestivalDirectionLink({
  item,
  origin,
  venueAddress,
}: {
  item: Parameters<typeof festivalDirections>[0];
  origin?: { latitude: number; longitude: number; label: string };
  venueAddress?: string;
}) {
  const { language } = useLanguage();
  const href = festivalDirections(item, origin, venueAddress);
  return href ? (
    <a href={href} target="_blank" rel="noreferrer">
      {copy[language].directions} {origin!.label} (Google Maps) ↗
    </a>
  ) : null;
}

export function PlanningTools({
  item,
  venueAddress,
  origin,
  festivals,
  discoveryLineups,
  favorites,
}: {
  item: Festival;
  venueAddress?: string;
  origin?: { latitude: number; longitude: number; label: string };
  festivals: RelatedFestival[];
  discoveryLineups?: DiscoveryLineups;
  favorites?: readonly string[];
}) {
  const { language, locale } = useLanguage();
  const t = copy[language];
  const hiatus = editionOnHiatus(item);
  const reasons = relatedCopy[language];
  const numbers = new Intl.NumberFormat(locale);
  const kilometers = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "kilometer",
    unitDisplay: "short",
  });
  const calendar = calendarUrls(item, language);
  const yearSuffix = item.editionYear ? `-${item.editionYear}` : "";
  const venue = hiatus ? undefined : item.venue;
  const address = hiatus ? undefined : venueAddress?.trim();
  const location = address || (item.city?.trim() && `${item.city.trim()}, ${item.country}`);
  const mapRoot = "https://www.openstreetmap.org";
  const map = venue
    ? `${mapRoot}/?mlat=${venue.latitude}&mlon=${venue.longitude}#map=17/${venue.latitude}/${venue.longitude}`
    : location
      ? `${mapRoot}/search?query=${encodeURIComponent(location)}`
      : null;
  const similar = similarFestivals(item, festivals, {
    lineups: discoveryLineups,
    favorites,
    locale,
  });
  return (
    <section className="planningSection">
      <div className="sectionHeading">
        <div>
          <div className="eyebrow">{t.eyebrow}</div>
          <h2>{t.calendar}</h2>
        </div>
      </div>
      <div className="planningActions">
        {calendar ? (
          <>
            <a href={calendar.ics} download={`${item.slug}${yearSuffix}.ics`}>
              {t.download}
            </a>
            <a href={calendar.google} target="_blank" rel="noreferrer">
              Google Calendar ↗
            </a>
            <a href={calendar.apple} download={`${item.slug}-apple-calendar${yearSuffix}.ics`}>
              {t.apple}
            </a>
          </>
        ) : (
          <span>{hiatus ? translate(language, "editionHiatus") : t.pending}</span>
        )}
        <FestivalDirectionLink item={item} origin={origin} venueAddress={venueAddress} />
        {map && (
          <a href={map} target="_blank" rel="noreferrer">
            {venue || address ? t.venueMap : t.cityMap}
          </a>
        )}
      </div>
      {!hiatus && (
        <StageTimetable entries={item.timetable} slug={item.slug} year={item.editionYear} />
      )}
      {similar.length > 0 && (
        <div className="recommendations">
          <h3>{reasons.title}</h3>
          {similar.map(({ festival, shared, favoriteCount, sharedGenres, gapDays, distance }) => (
            <Link
              href={`/festivals/${festival.slug}/${festival.editionYear ? `${festival.editionYear}/` : ""}`}
              key={festival.slug}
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
          ))}
        </div>
      )}
    </section>
  );
}
