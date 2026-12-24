import type { Coordinates } from "./festival-discovery.ts";

// Checks for festival facts that an editor types. The form, the draft and the approval share them.

/** Without `https://` a browser looks for the page on our own site. Only the ticket link may be empty. */
export function isFestivalLink(field: "officialUrl" | "ticketsUrl", value: unknown) {
  if (value !== null && typeof value !== "string") return false;
  const link = value?.trim();
  if (!link) return field === "ticketsUrl";
  if (link.length > 2048 || !/^https?:\/\/\S+$/i.test(link) || !URL.canParse(link)) return false;
  const { username, password } = new URL(link);
  return !username && !password;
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
