import { artistOrthographyKey } from "./catalog/artist-orthography.ts";
import type { Coordinates } from "./festival-discovery.ts";
import { isOnOfficialSite } from "./official-site.ts";

// Checks for festival facts that an editor types. The form, the draft and the approval share them.

export type FestivalLinkField = "officialUrl" | "ticketsUrl" | "setlistUrl";

/** The page of a festival series on setlist.fm, not of one edition, a concert or a search. */
const setlistPage = /^https:\/\/www\.setlist\.fm\/festivals\/[a-z0-9-]+-[0-9a-f]+\.html$/;

/** Without `https://` a browser looks for the page on our own site. Only the official link is required. */
export function isFestivalLink(field: FestivalLinkField, value: unknown) {
  if (value !== null && typeof value !== "string") return false;
  const link = value?.trim();
  if (!link) return field !== "officialUrl";
  if (field === "setlistUrl") return setlistPage.test(link);
  if (link.length > 2048 || !/^https?:\/\/\S+$/i.test(link) || !URL.canParse(link)) return false;
  const { username, password } = new URL(link);
  return !username && !password;
}

/** Names that an edited list no longer has. Another spelling of an apostrophe is the same act. */
export function removedActs(stored: readonly string[], edited: readonly string[]) {
  const key = (name: string) => artistOrthographyKey(name.trim().normalize("NFC"));
  const kept = new Set(edited.map(key));
  return stored.filter((name) => !kept.has(key(name)));
}

/** A reviewer compares removed acts with this page of the festival, so another site is no proof. */
export function isRemovalNotice(value: unknown, officialUrl: string): value is string {
  return (
    typeof value === "string" &&
    isFestivalLink("officialUrl", value) &&
    isOnOfficialSite(value.trim(), officialUrl, {
      httpPage: true,
      httpOfficial: true,
      reviewedSubdomain: true,
    })
  );
}

/**
 * Read latitude and longitude in the form that map sites copy, for example `52.5, 13.4`.
 * Empty input means unknown coordinates (`null`). Anything else is invalid (`undefined`).
 */
export function parseCoordinates(value: unknown): Coordinates | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  if (!value.trim()) return null;
  const match = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(value.trim());
  const [latitude, longitude] = match?.slice(1).map(Number) ?? [];
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? { latitude, longitude }
    : undefined;
}
