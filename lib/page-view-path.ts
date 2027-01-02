import { parseSeasonYear } from "./catalog/seasons";
import type { DatabaseReader } from "./database";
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

async function isPage(database: DatabaseReader, page: string[]) {
  if (plainPages.includes(page.join("/"))) return true;
  const [section, key, edition] = page;
  const { Artist, Festival, FestivalEdition, FestivalSource } = database.orm.public;
  const exists = async (rows: { first(): PromiseLike<unknown> }) => (await rows.first()) !== null;
  if (!key || page.length > 3) return false;
  if (edition) {
    if (section === "admin" && key === "sources")
      return exists(FestivalSource.where({ id: edition }).select("id"));
    const year = parseSeasonYear(edition);
    if (section !== "festivals" || !year) return false;
    return exists(
      FestivalEdition.where({ year })
        .where((row) => row.festival.some({ slug: key }))
        .select("id"),
    );
  }
  switch (section) {
    case "festivals":
      return exists(Festival.where({ slug: key }).select("id"));
    case "artists":
      return exists(Artist.where({ slug: key }).select("id"));
    case "editions": {
      const year = parseSeasonYear(key);
      return year !== undefined && exists(FestivalEdition.where({ year }).select("id"));
    }
    case "countries":
      return (
        /^[a-z]{2}$/.test(key) &&
        exists(Festival.where({ countryCode: key.toUpperCase() }).select("id"))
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
export async function countedPath(database: DatabaseReader, path: string) {
  const segments = path.split("/").filter(Boolean);
  const known = /^[a-z0-9/-]+$/.test(path) && (await isPage(database, segments));
  return known ? ["", ...segments, ""].join("/") : "/other/";
}
