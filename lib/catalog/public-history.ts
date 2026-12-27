import { Prisma, type PrismaClient } from "@prisma/client";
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
  publication: { source: string; sourceId: string; fields: string[]; evidence: Prisma.JsonValue },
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
  database: PrismaClient,
  festivalSlug: string,
  editionYear: number,
  officialUrl: string,
): Promise<EditionHistoryEntry[]> {
  const publications = await database.catalogPublication.findMany({
    where: { festivalSlug, editionYear, fields: { hasSome: publicationFields } },
    select: {
      createdAt: true,
      fields: true,
      source: true,
      sourceId: true,
      affectedArtistIds: true,
      evidence: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 20,
  });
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

type AnnouncementRow = {
  id: string;
  publishedAt: Date;
  fields: string[];
  slug: string;
  year: number;
  name: string;
  officialUrl: string;
};

export async function readPublicAnnouncements(
  database: PrismaClient,
  filters: AnnouncementFilters,
  pageSize = ANNOUNCEMENTS_PAGE_SIZE,
) {
  const country = filters.country
    ? Prisma.sql`AND festival."countryCode" = ${filters.country}`
    : Prisma.empty;
  const period = filters.days
    ? Prisma.sql`AND publication."createdAt" >= ${new Date(Date.now() - filters.days * 86_400_000)}`
    : Prisma.empty;
  const artist = filters.artist
    ? Prisma.sql`AND publication."affectedArtistIds" && ARRAY(
        SELECT id FROM "Artist" WHERE slug = ${filters.artist}
        UNION ALL
        SELECT former.id FROM "FormerArtist" former JOIN "Artist" artist ON artist.id = former."artistId"
        WHERE artist.slug = ${filters.artist}
      )`
    : Prisma.empty;
  const offset = (filters.page - 1) * pageSize;
  // Join exact edition identity before paginating; select only approved public facts.
  const [rows, countries] = await Promise.all([
    database.$queryRaw<AnnouncementRow[]>`
      SELECT publication.id, publication."createdAt" AS "publishedAt", publication.fields,
             festival.slug, edition.year, COALESCE(archived.name, festival.name) AS name,
             COALESCE(archived."officialUrl", festival."officialUrl") AS "officialUrl"
      FROM "CatalogPublication" publication
      JOIN "Festival" festival ON festival.slug = publication."festivalSlug"
      JOIN "FestivalEdition" edition ON edition."festivalId" = festival.id AND edition.year = publication."editionYear"
      LEFT JOIN "EditionArchivedFestival" archived ON archived."editionId" = edition.id
      WHERE publication.fields && ARRAY[${Prisma.join(publicationFields)}]::text[]
      AND edition."recordState" IN ('CURRENT', 'ARCHIVED')
      ${country} ${period} ${artist}
      ORDER BY publication."createdAt" DESC, publication.id DESC
      LIMIT ${pageSize + 1} OFFSET ${offset}
    `,
    database.festival.findMany({
      where: { editions: { some: { recordState: { in: ["CURRENT", "ARCHIVED"] } } } },
      distinct: ["countryCode"],
      select: { countryCode: true, country: true },
      orderBy: [{ countryCode: "asc" }, { id: "asc" }],
    }),
  ]);
  return {
    countries,
    hasNext: rows.length > pageSize && filters.page < ANNOUNCEMENTS_MAX_PAGE,
    entries: rows.slice(0, pageSize).map(({ fields, publishedAt, ...entry }) => ({
      ...entry,
      publishedAt: publishedAt.toISOString(),
      categories: publicCategories(fields),
    })),
  };
}
