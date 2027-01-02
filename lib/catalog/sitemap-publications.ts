import { and, or } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader } from "../database";
import type { Festival } from "../domain/festival";
import { editionKey } from "./freshness";

type SitemapPublication = {
  festival: string | null;
  venue: string | null;
  directory: string | null;
  edition: string | null;
  listing: string | null;
  appearance: string | null;
  sharedName: string | null;
};

export async function readSitemapPublications(db: DatabaseReader, now: Date) {
  // These are public field identifiers, not audit values or source checks.
  // Venue dates apply only where the current public projection renders the venue.
  // A festival name is shared by all editions that are not archived, even across year boundaries.
  // Agent conflict resolutions publish provenance rendered on the edition dossier,
  // even when their changed fields are not otherwise displayed there.
  const date = { codecId: "pg/timestamp-date@1", nullable: true } as const;
  const newest = db.raw.sql`
    SELECT "festivalSlug" AS slug, "editionYear" AS year,
      MAX("createdAt") FILTER (WHERE fields && ARRAY[
        'name', 'city', 'country', 'countryCode', 'genres', 'officialUrl',
        'startDate', 'endDate', 'dateLabel', 'status', 'completeness', 'ticketStatus',
        'ticketsUrl', 'lineup', 'headliners', 'finalLineup', 'lineupDays', 'timetable', 'recordState',
        'arrival', 'overview', 'camping', 'saleStart', 'organizer', 'setlistUrl'
      ]) AS festival,
      MAX("createdAt") FILTER (WHERE 'venue' = ANY(fields)) AS "venue",
      MAX("createdAt") FILTER (WHERE fields && ARRAY[
        'city', 'country', 'countryCode', 'genres', 'startDate', 'endDate', 'status',
        'ticketStatus', 'ticketsUrl', 'lineup', 'headliners', 'finalLineup', 'recordState'
      ]) AS directory,
      MAX("createdAt") FILTER (WHERE fields && ARRAY[
        'startDate', 'endDate', 'status', 'completeness', 'lineup', 'headliners', 'recordState',
        'arrival', 'overview', 'camping', 'saleStart', 'organizer'
      ] OR (
        source = 'ADMIN'
        AND evidence->>'reviewPolicy' = 'openclaw-import-conflicts-v1'
        AND cardinality(fields) > 0
      )) AS edition,
      MAX("createdAt") FILTER (WHERE fields && ARRAY[
        'startDate', 'endDate', 'status', 'recordState', 'lineup', 'headliners', 'finalLineup'
      ]) AS listing,
      MAX("createdAt") FILTER (WHERE fields && ARRAY['city', 'countryCode', 'startDate']) AS appearance,
      MAX("createdAt") FILTER (WHERE 'name' = ANY(fields)) AS "sharedName"
    FROM "CatalogPublication"
    WHERE "createdAt" <= (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')
    GROUP BY "festivalSlug", "editionYear"`.returnsRow({
    slug: "pg/text@1",
    year: "pg/int4@1",
    festival: date,
    venue: date,
    directory: date,
    edition: date,
    listing: date,
    appearance: date,
    sharedName: date,
  });
  const rows = await db.query(newest.build());
  return new Map(
    rows.map(({ slug, year, ...dates }) => [
      editionKey(slug, year),
      {
        slug,
        ...(Object.fromEntries(
          Object.entries(dates).map(([scope, date]) => [scope, date?.toISOString() ?? null]),
        ) as SitemapPublication),
      },
    ]),
  );
}

// Match the already validated, rendered tier projection inside the same read
// transaction. The approval time, not the source observation, changes the page.
export async function readSitemapTicketOfferApprovals(
  db: DatabaseReader,
  festivals: readonly Festival[],
  now: Date,
) {
  const rendered = festivals.flatMap(({ slug, ticketOffers }) =>
    ticketOffers ? [{ slug, ...ticketOffers }] : [],
  );
  if (rendered.length === 0) return new Map<string, string>();
  const rows = await db.orm.public.TicketOfferProposalSnapshot.where((row) =>
    or(
      ...rendered.map(({ slug, editionYear, sourceUrl, observedAt }) =>
        and(
          row.edition.some((edition) =>
            and(edition.year.eq(editionYear), edition.festival.some({ slug })),
          ),
          row.sourceUrl.eq(sourceUrl),
          row.observedAt.eq(new Date(observedAt)),
        ),
      ),
    ),
  )
    .where((row) =>
      row.decision.some((decision) =>
        and(decision.decision.eq("approve"), decision.createdAt.lte(now)),
      ),
    )
    .select("id")
    .include("edition", (edition) =>
      edition.select("year").include("festival", (festival) => festival.select("slug")),
    )
    .include("decision", (decision) => decision.select("createdAt"))
    .all();
  return new Map(
    rows.flatMap(({ edition, decision }) =>
      decision
        ? [[editionKey(edition!.festival!.slug, edition!.year), decision.createdAt.toISOString()]]
        : [],
    ),
  );
}
