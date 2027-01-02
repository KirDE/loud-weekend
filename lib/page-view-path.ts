import type { PrismaClient } from "@prisma/client";
import { parseSeasonYear } from "./catalog/seasons";
import { isGuideTopic } from "./festival-guides";

export const plainPages = [
  "",
  "about",
  "account-data",
  "admin",
  "admin/corrections",
  "announcements",
  "archive",
  "artists",
  "browse",
  "countries",
  "data-quality",
  "faq",
  "group-trips",
  "impressum",
  "months",
  "notifications",
  "notifications/confirm-email",
  "planner",
  "planner/artists",
  "planner/budget",
  "planner/calendar",
  "planner/playlist",
  "privacy",
  "submit",
];

async function isPage(database: PrismaClient, page: string[]) {
  if (plainPages.includes(page.join("/"))) return true;
  const [section, key, edition] = page;
  if (!key || page.length > 3) return false;
  if (edition) {
    if (section === "admin" && key === "sources")
      return (await database.festivalSource.count({ where: { id: edition } })) > 0;
    const year = parseSeasonYear(edition);
    if (section !== "festivals" || !year) return false;
    return (await database.festivalEdition.count({ where: { festival: { slug: key }, year } })) > 0;
  }
  switch (section) {
    case "festivals":
      return (await database.festival.count({ where: { slug: key } })) > 0;
    case "artists":
      return (await database.artist.count({ where: { slug: key } })) > 0;
    case "editions": {
      const year = parseSeasonYear(key);
      return Boolean(year) && (await database.festivalEdition.count({ where: { year } })) > 0;
    }
    case "countries":
      return (
        /^[a-z]{2}$/.test(key) &&
        (await database.festival.count({ where: { countryCode: key.toUpperCase() } })) > 0
      );
    case "months":
      return /^(?:0[1-9]|1[0-2])$/.test(key);
    case "guides":
      return isGuideTopic(key);
    default:
      return false;
  }
}

/** Anyone can report any path. Paths that are not a page share one row, so the table stays bounded. */
export async function countedPath(database: PrismaClient, path: string) {
  const segments = path.split("/").filter(Boolean);
  const known = /^[a-z0-9/-]+$/.test(path) && (await isPage(database, segments));
  return known ? ["", ...segments, ""].join("/") : "/other/";
}
