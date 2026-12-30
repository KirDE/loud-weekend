import { festivalDateInterval, formatFestivalDateRange } from "./festival-dates.ts";
import { announcedArtists, cancelledNames } from "./festival-lineup.ts";
import { festivalPlace } from "./festival-place.ts";
import type { Festival } from "@/lib/domain/festival";
import type { ArtistProfile } from "./domain/artist";
import type { FestivalEdition } from "./domain/edition";

import { editionOnHiatus } from "./edition-lifecycle.ts";
import { leadingNames } from "./festival-count.ts";
import type { Language } from "./language-preference.ts";
import { absoluteFileUrl, absolutePublicUrl } from "./public-url.ts";
import { hasPreviewImage, socialPreviewImageUrl } from "./social-preview.ts";

type SeoFestival = Festival | FestivalEdition;

export { absolutePublicUrl, canonicalPath, SITE_ORIGIN } from "./public-url.ts";

function confirmedActs(item: SeoFestival) {
  const cancelled = cancelledNames(item.lineupDays);
  const names = announcedArtists(item).filter((name) => !cancelled.has(name));
  return [...new Set(names.map((name) => name.trim()).filter(Boolean))];
}

type DatedEvent = Pick<
  SeoFestival,
  | "slug"
  | "name"
  | "editionYear"
  | "editionLifecycle"
  | "officialUrl"
  | "startDate"
  | "endDate"
  | "venue"
  | "city"
  | "country"
  | "countryCode"
>;

/** When and where an edition takes place, or null for a pause or without a valid date. */
function datedEvent(item: DatedEvent, path = `/festivals/${item.slug}`) {
  const { startDate, venue } = item;
  if (editionOnHiatus(item) || !startDate || !festivalDateInterval(item)) return null;
  return {
    "@type": "MusicEvent",
    name: item.name,
    startDate,
    ...(item.endDate ? { endDate: item.endDate } : {}),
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
    url: absolutePublicUrl(path),
  };
}

/** An artist with the public links and the confirmed, dated appearances. */
export function artistMusicGroup(
  artist: Pick<ArtistProfile, "slug" | "name" | "aliases" | "genres" | "links" | "media">,
  appearances: readonly (DatedEvent & { cancelled?: boolean })[],
) {
  const events = appearances.flatMap((item) => {
    const year = item.editionYear ? `/${item.editionYear}` : "";
    const event = item.cancelled ? null : datedEvent(item, `/festivals/${item.slug}${year}`);
    return event ?? [];
  });
  const links = artist.links.filter(({ verified }) => verified).map(({ url }) => url);
  return {
    "@context": "https://schema.org",
    "@type": "MusicGroup",
    name: artist.name,
    url: absolutePublicUrl(`/artists/${artist.slug}`),
    ...(artist.aliases.length && { alternateName: artist.aliases }),
    ...(artist.genres.length && { genre: artist.genres }),
    ...(artist.media?.picture && { image: absoluteFileUrl(artist.media.picture.url) }),
    ...(links.length && { sameAs: links }),
    ...(events.length && { event: events }),
  };
}

export function festivalMusicEvent(item: SeoFestival, language?: Language, path?: string) {
  const event = datedEvent(item, path);
  if (!event) return null;
  const performers = confirmedActs(item).map((name) => ({ "@type": "MusicGroup", name }));
  const image =
    item.editionYear && (!("recordState" in item) || hasPreviewImage(item.recordState))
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
    ...event,
    description: festivalDescription(item, language),
    ...(image ? { image: [image] } : {}),
    ...(item.status !== "tba" ? { eventStatus: "https://schema.org/EventScheduled" } : {}),
    ...(performers.length ? { performer: performers } : {}),
    ...(organizer && {
      organizer: {
        "@type": "Organization",
        name: organizer.name,
        ...(organizer.url && { url: organizer.url }),
      },
    }),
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
  const dates = formatFestivalDateRange(item, language, "");
  const artists = confirmedActs(item);
  const copy = festivalDescriptionCopy[language];
  const facts = [
    festivalPlace(item, language),
    dates,
    artists.length ? `${copy.announced}: ${leadingNames(language, artists)}` : "",
  ].filter(Boolean);

  return facts.length ? `${title} · ${facts.join(" · ")}.` : `${title} · ${copy.fallback}`;
}
