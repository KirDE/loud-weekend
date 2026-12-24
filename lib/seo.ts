import { festivalDateInterval, formatFestivalDateRange } from "./festival-dates.ts";
import { announcedArtists } from "./festival-lineup.ts";
import type { Festival } from "@/lib/domain/festival";
import type { FestivalEdition } from "./domain/edition";

import { editionOnHiatus } from "./edition-lifecycle.ts";
import { supportedLanguages } from "./catalog/public.ts";
import type { Language } from "./language-preference.ts";
import { absolutePublicUrl, canonicalPath } from "./public-url.ts";
import { socialPreviewImageUrl } from "./social-preview.ts";

type SeoFestival = Festival | FestivalEdition;

export { absolutePublicUrl, canonicalPath, SITE_ORIGIN } from "./public-url.ts";

export function localizedAlternates(path: string): Record<string, string> {
  const canonical = canonicalPath(path);
  return Object.fromEntries([
    ["x-default", canonical],
    ...supportedLanguages.map((lang) => [lang, `/${lang}${canonical}`]),
  ]);
}

export function festivalMusicEvent(item: SeoFestival, language?: Language, path?: string) {
  if (editionOnHiatus(item)) return null;
  const { startDate, venue } = item;
  if (!startDate || !festivalDateInterval(item)) return null;
  const performers = [...new Set(announcedArtists(item))]
    .filter((name) => name.trim())
    .map((name) => ({ "@type": "MusicGroup", name }));
  const image =
    item.editionYear && (!("recordState" in item) || item.recordState !== "tracking")
      ? socialPreviewImageUrl(
          { kind: "festivals", slug: item.slug, year: item.editionYear },
          language,
        )
      : undefined;
  const currentTickets = !("recordState" in item) || item.recordState === "current";
  const organizer =
    item.organizer?.editionYear === item.editionYear &&
    (!("recordState" in item) || item.recordState !== "tracking")
      ? item.organizer
      : undefined;

  return {
    "@context": "https://schema.org",
    "@type": "MusicEvent",
    name: item.name,
    description: festivalDescription(item, language),
    ...(image ? { image: [image] } : {}),
    startDate,
    ...(item.endDate ? { endDate: item.endDate } : {}),
    ...(item.status !== "tba" ? { eventStatus: "https://schema.org/EventScheduled" } : {}),
    location: {
      "@type": "Place",
      name: venue?.name || item.city || item.country,
      ...(venue
        ? {
            geo: {
              "@type": "GeoCoordinates",
              latitude: venue.latitude,
              longitude: venue.longitude,
            },
          }
        : {}),
      address: {
        "@type": "PostalAddress",
        addressCountry: item.countryCode,
        ...(item.city ? { addressLocality: item.city } : {}),
      },
    },
    ...(performers.length ? { performer: performers } : {}),
    ...(organizer && {
      organizer: {
        "@type": "Organization",
        name: organizer.name,
        ...(organizer.url && { url: organizer.url }),
      },
    }),
    url: absolutePublicUrl(`${language ? `/${language}` : ""}${path ?? `/festivals/${item.slug}`}`),
    sameAs: item.officialUrl,
    ...(currentTickets && item.ticketStatus === "free" ? { isAccessibleForFree: true } : {}),
  };
}

const festivalDescriptionCopy = {
  en: { announced: "Announced acts", fallback: "Festival information on Loud Weekend." },
  de: { announced: "Angekündigte Acts", fallback: "Festivalinfos auf Loud Weekend." },
  ru: { announced: "Объявленные артисты", fallback: "Информация о фестивале на Loud Weekend." },
};

/** Use only the public edition projection, never facts retained for a paused edition. */
export function festivalDescription(item: SeoFestival, language: "en" | "de" | "ru" = "en") {
  if (editionOnHiatus(item)) {
    const descriptions = {
      en: `${item.name} ${item.editionYear}: edition on hiatus. Official announcement and source.`,
      de: `${item.name} ${item.editionYear}: Festivalausgabe pausiert. Offizielle Mitteilung und Quelle.`,
      ru: `${item.name} ${item.editionYear}: фестиваль на паузе. Официальное объявление и источник.`,
    };
    return descriptions[language];
  }
  const title = item.editionYear ? `${item.name} ${item.editionYear}` : item.name;
  const regions = new Intl.DisplayNames([language], { type: "region", fallback: "none" });
  const country = item.country?.trim() && (regions.of(item.countryCode) ?? item.country.trim());
  const location = [item.city?.trim(), country].filter(Boolean).join(", ");
  const dates = formatFestivalDateRange(item, language, "");
  const artists = [
    ...new Set(
      announcedArtists(item)
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ].slice(0, 3);
  const copy = festivalDescriptionCopy[language];
  const facts = [
    location,
    dates,
    artists.length ? `${copy.announced}: ${new Intl.ListFormat(language).format(artists)}` : "",
  ].filter(Boolean);

  return facts.length ? `${title} · ${facts.join(" · ")}.` : `${title} · ${copy.fallback}`;
}
