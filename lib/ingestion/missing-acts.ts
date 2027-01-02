import { artistAliasIndex } from "../catalog/artist-aliases.ts";
import { maySpellOneAct } from "../catalog/artist-near-names.ts";
import type { Database } from "../database.ts";

/** A page with fewer of the stored acts is a teaser and proves nothing about the others. */
const LEAST_SHARE = 0.75;

type Roster = { editionId: string; url: string; checkedAt: Date | null; names: string[] | null };

/**
 * The acts in the newest result with a roster, for each enabled source at its present address.
 * The names are null when the page was read and never had a roster. They are empty when nobody knows its
 * roster: the page has not been read for this edition, or that result is under review without the names.
 */
async function readNewestRosters(database: Database) {
  const rosters = database.raw.sql`
    SELECT s."editionId", s.url, run."endedAt" AS "checkedAt",
      CASE
        WHEN run."endedAt" IS NOT NULL
          THEN run.headliners || run.lineup
        WHEN NOT EXISTS (
          SELECT 1 FROM "IngestionAttempt" a
          JOIN "IngestionCandidate" c ON c."attemptId" = a.id
          WHERE a."festivalSlug" = s."festivalSlug" AND a."requestedUrl" = s.url
            AND c.normalized -> 'observedEditionYears' = jsonb_build_array(s."editionYear")
        ) THEN '[]'
      END AS names
    FROM "FestivalSource" s
    LEFT JOIN LATERAL (
      SELECT a."endedAt", bill.headliners, bill.lineup
      FROM "IngestionAttempt" a
      JOIN "IngestionCandidate" c ON c."attemptId" = a.id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN jsonb_typeof(c.normalized -> 'headliners') = 'array'
            THEN c.normalized -> 'headliners' ELSE '[]' END AS headliners,
          CASE WHEN jsonb_typeof(c.normalized -> 'lineup') = 'array'
            THEN c.normalized -> 'lineup' ELSE '[]' END AS lineup
      ) bill
      WHERE a."festivalSlug" = s."festivalSlug" AND a."requestedUrl" = s.url
        AND (c.normalized = '{}' OR (
          c.normalized -> 'observedEditionYears' = jsonb_build_array(s."editionYear")
          AND bill.headliners || bill.lineup <> '[]'
        ))
      ORDER BY a."endedAt" DESC
      LIMIT 1
    ) run ON true
    WHERE s.enabled AND s."editionId" IS NOT NULL
    ORDER BY s.url
  `;
  const plan = rosters
    .returnsRow({
      editionId: "pg/text@1",
      url: "pg/text@1",
      checkedAt: { codecId: "pg/timestamp-date@1", nullable: true },
      names: { codecId: "pg/jsonb@1", nullable: true },
    })
    .build();
  return (await database.query(plan)) as Roster[];
}

/**
 * Published acts that no source of the edition names any more, although its pages show most of the bill.
 * docs/ingestion-health.md#acts-missing-from-the-official-pages describes the next step.
 */
export async function missingActDiagnostics(database: Database) {
  const { Artist, FestivalEdition } = database.orm.public;
  const [rosters, artists, current] = await Promise.all([
    readNewestRosters(database),
    Artist.select("id", "slug", "name", "aliases").all(),
    FestivalEdition.where({ recordState: "CURRENT" })
      .select("id", "year")
      .include("festival", (festival) => festival.select("slug"))
      .include("lineup", (entry) =>
        entry
          .where({ status: "ANNOUNCED" })
          .orderBy([(row) => row.billing.asc(), (row) => row.position.asc()])
          .include("artist", (artist) => artist.select("id", "name")),
      )
      .all(),
  ]);
  const owners = artistAliasIndex(artists, { orthography: true });
  const editions = current.toSorted((a, b) => (a.festival!.slug < b.festival!.slug ? -1 : 1));
  const pages = Map.groupBy(rosters, ({ editionId }) => editionId);
  return editions.flatMap(({ id, year, festival, lineup }) => {
    const sources = pages.get(id) ?? [];
    if (sources.some(({ names }) => names?.length === 0)) return [];
    const names = sources.flatMap((source) => source.names ?? []);
    const seen = new Set(names.flatMap((name) => owners(name).map((artist) => artist.id)));
    const missing = lineup.map(({ artist }) => artist!).filter((artist) => !seen.has(artist.id));
    if (!missing.length || missing.length > lineup.length * (1 - LEAST_SHARE)) return [];
    return {
      id,
      slug: festival!.slug,
      year,
      // The page may name the act in another way, also one that is on our bill as a second artist.
      acts: missing.map(({ name }) => ({
        name,
        spelling: names.find((other) => maySpellOneAct(name, other)) ?? null,
      })),
      pages: sources.flatMap(({ url, checkedAt }) =>
        checkedAt ? { url, checkedAt: checkedAt.toISOString() } : [],
      ),
    };
  });
}

export type MissingActDiagnostics = Awaited<ReturnType<typeof missingActDiagnostics>>;
