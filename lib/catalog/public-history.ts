import { param } from "@prisma/orm-postgres/runtime";
import type { Database } from "../database.ts";
import { listValues } from "../database-values.ts";
import { isOnOfficialSite } from "../official-site.ts";
import { publishedChangeReader, type PublishedChange } from "./public-history-changes.ts";

const categories = {
  dates: ["startDate", "endDate", "dateLabel"],
  lineup: ["lineup", "headliners", "lineupDays"],
  tickets: ["ticketsUrl", "ticketStatus"],
  status: ["status"],
  timetable: ["timetable"],
} as const;

const publicationFields = Object.values(categories).flat();
/** Prisma 8 binds no list, so the names travel as JSON text. */
const publicFieldNames = JSON.stringify(publicationFields);

function publicCategories(fields: string[]) {
  return (Object.keys(categories) as (keyof typeof categories)[]).filter((category) =>
    categories[category].some((field) => fields.includes(field)),
  );
}

export type EditionHistoryEntry = {
  publishedAt: string;
  categories: (keyof typeof categories)[];
  /** Recorded details; a category without them keeps its general description. */
  changes?: Partial<Record<keyof typeof categories, PublishedChange[]>>;
  sourceUrl?: string;
};

// Only the reviewed day allocation importer guarantees that receipt evidence
// points to a public organizer page. Do not expose generic editorial evidence.
function lineupHistorySource(
  publication: { source: string; sourceId: string; fields: string[]; evidence: unknown },
  officialUrl: string,
) {
  const { source, sourceId, fields, evidence } = publication;
  if (
    source !== "ADMIN" ||
    !sourceId.startsWith("lineup-days:") ||
    fields.length !== 1 ||
    fields[0] !== "lineupDays" ||
    !evidence ||
    typeof evidence !== "object" ||
    Array.isArray(evidence) ||
    !("sourceUrl" in evidence) ||
    typeof evidence.sourceUrl !== "string"
  )
    return undefined;

  const url = URL.parse(evidence.sourceUrl);
  if (
    url &&
    isOnOfficialSite(url.href, officialUrl) &&
    !url.href.includes("?") &&
    !url.href.includes("#")
  )
    return url.href;
}

export async function readEditionHistory(
  database: Database,
  festivalSlug: string,
  editionYear: number,
  officialUrl: string,
): Promise<EditionHistoryEntry[]> {
  const rows = await database.orm.public.CatalogPublication.where({ festivalSlug, editionYear })
    .where(({ fields }) =>
      database.raw
        .sql`${fields} && ARRAY(SELECT jsonb_array_elements_text(${publicFieldNames}::jsonb))`.returns(
        "pg/bool@1",
      ),
    )
    .select("createdAt", "fields", "source", "sourceId", "affectedArtistIds", "evidence")
    .orderBy([(row) => row.createdAt.desc(), (row) => row.id.desc()])
    .limit(20)
    .all();
  const publications = rows.map((row) => ({
    ...row,
    fields: listValues(row.fields),
    affectedArtistIds: listValues(row.affectedArtistIds),
  }));
  const readChanges = await publishedChangeReader(database, festivalSlug, publications);
  return publications.map((publication) => {
    const sourceUrl = lineupHistorySource(publication, officialUrl);
    const changed = publicCategories(publication.fields);
    const details = changed.flatMap((category) => {
      const fields = categories[category].filter((field) => publication.fields.includes(field));
      const changes = readChanges(publication, fields);
      return changes ? [[category, changes]] : [];
    });
    return {
      publishedAt: publication.createdAt.toISOString(),
      categories: changed,
      ...(details.length ? { changes: Object.fromEntries(details) } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
    };
  });
}

export const ANNOUNCEMENTS_PAGE_SIZE = 20;
export const ANNOUNCEMENTS_MAX_PAGE = 100;

export type AnnouncementFilters = {
  country: string;
  artist: string;
  days: 30 | 90 | null;
  page: number;
};

export function announcementFilters(
  query: Record<string, string | string[] | undefined>,
): AnnouncementFilters {
  return {
    country:
      typeof query.country === "string" && /^[A-Z]{2}$/.test(query.country) ? query.country : "",
    artist:
      typeof query.artist === "string" && /^[a-z0-9-]{1,200}$/.test(query.artist)
        ? query.artist
        : "",
    days: query.period === "30" ? 30 : query.period === "90" ? 90 : null,
    page:
      typeof query.page === "string" && /^[1-9]\d{0,2}$/.test(query.page)
        ? Math.min(Number(query.page), ANNOUNCEMENTS_MAX_PAGE)
        : 1,
  };
}

export async function readPublicAnnouncements(
  database: Database,
  filters: AnnouncementFilters,
  pageSize = ANNOUNCEMENTS_PAGE_SIZE,
) {
  const { sql } = database.raw;
  const country = filters.country
    ? sql`festival."countryCode" = ${filters.country}`.returns("pg/bool@1")
    : true;
  const since = Date.now() - (filters.days ?? 0) * 86_400_000;
  const period = filters.days
    ? sql`publication."createdAt" >= ${param(new Date(since), { codecId: "pg/timestamp-date@1" })}`.returns(
        "pg/bool@1",
      )
    : true;
  const artist = filters.artist
    ? sql`publication."affectedArtistIds" && ARRAY(
        SELECT id FROM "Artist" WHERE slug = ${filters.artist}
        UNION ALL
        SELECT former.id FROM "FormerArtist" former JOIN "Artist" artist ON artist.id = former."artistId"
        WHERE artist.slug = ${filters.artist}
      )`.returns("pg/bool@1")
    : true;
  const offset = (filters.page - 1) * pageSize;
  const { CatalogPublication, Festival, FestivalEdition } = database.sql.public;
  // Join exact edition identity before paginating; select only approved public facts.
  const newest = sql`
      SELECT publication.id, publication."createdAt" AS "publishedAt", publication.fields,
             festival.slug, edition.year, COALESCE(archived.name, festival.name) AS name,
             COALESCE(archived."officialUrl", festival."officialUrl") AS "officialUrl"
      FROM "CatalogPublication" publication
      JOIN "Festival" festival ON festival.slug = publication."festivalSlug"
      JOIN "FestivalEdition" edition ON edition."festivalId" = festival.id AND edition.year = publication."editionYear"
      LEFT JOIN "EditionArchivedFestival" archived ON archived."editionId" = edition.id
      WHERE publication.fields && ARRAY(SELECT jsonb_array_elements_text(${publicFieldNames}::jsonb))
      AND edition."recordState" IN ('CURRENT', 'ARCHIVED')
      AND ${country} AND ${period} AND ${artist}
      ORDER BY publication."createdAt" DESC, publication.id DESC
      LIMIT ${pageSize + 1} OFFSET ${offset}
    `.returnsRow({
    id: CatalogPublication.columns.id,
    publishedAt: CatalogPublication.columns.createdAt,
    fields: CatalogPublication.columns.fields,
    slug: Festival.columns.slug,
    year: FestivalEdition.columns.year,
    name: Festival.columns.name,
    officialUrl: Festival.columns.officialUrl,
  });
  const [rows, countries] = await Promise.all([
    database.query(newest.build()),
    database.orm.public.Festival.where((festival) =>
      festival.editions.some((edition) => edition.recordState.in(["CURRENT", "ARCHIVED"])),
    )
      .select("countryCode", "country")
      .orderBy([(festival) => festival.countryCode.asc(), (festival) => festival.id.asc()])
      .distinctOn("countryCode")
      .all(),
  ]);
  return {
    countries,
    hasNext: rows.length > pageSize && filters.page < ANNOUNCEMENTS_MAX_PAGE,
    entries: rows.slice(0, pageSize).map(({ fields, publishedAt, ...entry }) => ({
      ...entry,
      publishedAt: publishedAt.toISOString(),
      categories: publicCategories(listValues(fields)),
    })),
  };
}
