import { readArtistSelection, type ArtistMatchMode } from "./discovery-artists.ts";
import { discoverySorts, type DiscoverySort } from "./discovery-sort.ts";
import {
  defaultDiscoveryDates,
  readDiscoveryDates,
  type DiscoveryDates,
} from "./discovery-dates.ts";
import type { Coordinates } from "./festival-discovery.ts";

export const discoveryOrigins = {
  berlin: { coordinates: { latitude: 52.52, longitude: 13.405 } },
  cologne: { coordinates: { latitude: 50.9375, longitude: 6.9603 } },
  amsterdam: { coordinates: { latitude: 52.3676, longitude: 4.9041 } },
  london: { coordinates: { latitude: 51.5072, longitude: -0.1276 } },
  prague: { coordinates: { latitude: 50.0755, longitude: 14.4378 } },
} satisfies Record<string, { coordinates: Coordinates }>;

export const discoveryDistances = ["100", "250", "500", "1000", "2000"] as const;

export type CustomOrigin = {
  name: string;
  countryCode: string;
  latitude: number;
  longitude: number;
};

export function readCustomOrigin(value: unknown): CustomOrigin | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { name, countryCode, latitude, longitude } = value as Record<string, unknown>;
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 150 ||
    typeof countryCode !== "string" ||
    !/^[A-Z]{2}$/.test(countryCode) ||
    typeof latitude !== "number" ||
    !Number.isFinite(latitude) ||
    Math.abs(latitude) > 90 ||
    typeof longitude !== "number" ||
    !Number.isFinite(longitude) ||
    Math.abs(longitude) > 180
  )
    return undefined;
  return { name, countryCode, latitude, longitude };
}

export type DiscoveryPreferences = DiscoveryDates & {
  query: string;
  country: string;
  announcedOnly: boolean;
  month: string;
  ticketsOnly: boolean;
  genre: string;
  origin: keyof typeof discoveryOrigins;
  customOrigin?: CustomOrigin;
  maxDistance: string;
  sort: DiscoverySort;
  artistSelection?: string[];
  artistMatch?: ArtistMatchMode;
};

export const defaultDiscoveryPreferences: DiscoveryPreferences = {
  ...defaultDiscoveryDates,
  query: "",
  country: "all",
  announcedOnly: false,
  month: "all",
  ticketsOnly: false,
  genre: "all",
  origin: "berlin",
  maxDistance: "all",
  sort: "date",
};

/** How many filters of the panel narrow the list. The origin only acts through the distance. */
export function activePanelFilters(filters: DiscoveryPreferences) {
  return [
    filters.dateFrom || filters.dateTo,
    filters.maxDays !== "all",
    filters.weekendOnly,
    filters.announcedOnly,
    filters.ticketsOnly,
    filters.maxDistance !== "all",
    filters.artistSelection?.length,
  ].filter(Boolean).length;
}

/** Whether "Clear all" changes anything: also the origin and the order go back to their default. */
export function isDefaultDiscovery(filters: DiscoveryPreferences) {
  const { origin, sort, query, country, month, genre } = defaultDiscoveryPreferences;
  return (
    !activePanelFilters(filters) &&
    !filters.customOrigin &&
    Object.entries({ origin, sort, query, country, month, genre }).every(
      ([key, value]) => filters[key as keyof DiscoveryPreferences] === value,
    )
  );
}

export function readDiscoveryPreferences(value: unknown): DiscoveryPreferences {
  const fields = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const customOrigin = readCustomOrigin(fields.customOrigin);
  return {
    ...readDiscoveryDates(fields),
    ...(Array.isArray(fields.artistSelection)
      ? { artistSelection: readArtistSelection(fields.artistSelection) }
      : {}),
    ...(fields.artistMatch === "any" || fields.artistMatch === "all"
      ? { artistMatch: fields.artistMatch }
      : {}),
    query: typeof fields.query === "string" ? fields.query : defaultDiscoveryPreferences.query,
    country:
      typeof fields.country === "string" && /^[A-Z]{2}$/.test(fields.country)
        ? fields.country
        : defaultDiscoveryPreferences.country,
    announcedOnly: fields.announcedOnly === true,
    month:
      typeof fields.month === "string" && /^(0[1-9]|1[0-2])$/.test(fields.month)
        ? fields.month
        : defaultDiscoveryPreferences.month,
    ticketsOnly: fields.ticketsOnly === true,
    genre:
      typeof fields.genre === "string" && fields.genre.trim()
        ? fields.genre
        : defaultDiscoveryPreferences.genre,
    origin:
      typeof fields.origin === "string" && Object.hasOwn(discoveryOrigins, fields.origin)
        ? (fields.origin as DiscoveryPreferences["origin"])
        : defaultDiscoveryPreferences.origin,
    sort: discoverySorts.find((sort) => sort === fields.sort) ?? defaultDiscoveryPreferences.sort,
    maxDistance:
      discoveryDistances.find((distance) => distance === fields.maxDistance) ??
      defaultDiscoveryPreferences.maxDistance,
    ...(customOrigin && { customOrigin }),
  };
}
