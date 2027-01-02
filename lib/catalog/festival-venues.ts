import type { Festival, FestivalVenue } from "../domain/festival.ts";
import { isOnOfficialSite, officialSiteHost } from "../official-site.ts";

export function sameVenueCity(city: string | undefined, reviewed: string) {
  const key = (value: string) =>
    value.trim().normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return !!city && key(city) === key(reviewed);
}

type StoredVenue = Omit<FestivalVenue, "source"> & {
  editionYear: number;
  countryCode: string;
  city: string;
  organizerHost: string;
  sourceUrl: string;
};

export function publicFestivalVenue(
  venue: StoredVenue | null | undefined,
  festival: Pick<Festival, "editionYear" | "countryCode" | "city" | "officialUrl">,
): FestivalVenue | undefined {
  if (
    !venue ||
    venue.editionYear !== festival.editionYear ||
    venue.countryCode !== festival.countryCode ||
    !sameVenueCity(festival.city, venue.city) ||
    officialSiteHost(festival.officialUrl) !== venue.organizerHost ||
    !isOnOfficialSite(venue.sourceUrl, festival.officialUrl)
  )
    return;
  const { latitude, longitude, name, sourceUrl, checkedOn } = venue;
  return {
    latitude,
    longitude,
    name,
    source: sourceUrl,
    checkedOn,
  };
}
