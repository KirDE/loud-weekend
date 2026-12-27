import type { PrismaClient } from "@prisma/client";
import { artistAliasIndex } from "../catalog/artist-aliases.ts";
import { maySpellOneAct } from "../catalog/artist-near-names.ts";

/** A page with fewer of the stored acts is a teaser and proves nothing about the others. */
const LEAST_SHARE = 0.75;

type Roster = { editionId: string; url: string; checkedAt: Date | null; names: string[] | null };

/**
 * The acts in the newest result with a roster, for each enabled source at its present address.
 * The names are null when the page was read and never had a roster. They are empty when nobody knows its
 * roster: the page has not been read for this edition, or that result is under review without the names.
 */
function readNewestRosters(db: PrismaClient) {
  return db.$queryRaw<Roster[]>`
    SELECT s."editionId", s.url, run."endedAt" AS "checkedAt",
      CASE
        WHEN run."endedAt" IS NOT NULL
          THEN ARRAY(SELECT jsonb_array_elements_text(run.headliners || run.lineup))
        WHEN NOT EXISTS (
          SELECT 1 FROM "IngestionAttempt" a
          JOIN "IngestionCandidate" c ON c."attemptId" = a.id
          WHERE a."festivalSlug" = s."festivalSlug" AND a."requestedUrl" = s.url
            AND c.normalized -> 'observedEditionYears' = jsonb_build_array(s."editionYear")
        ) THEN '{}'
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
}

/**
 * Published acts that no source of the edition names any more, although its pages show most of the bill.
 * docs/ingestion-health.md#acts-missing-from-the-official-pages describes the next step.
 */
export async function missingActDiagnostics(db: PrismaClient) {
  const [rosters, artists, editions] = await Promise.all([
    readNewestRosters(db),
    db.artist.findMany({ select: { id: true, slug: true, name: true, aliases: true } }),
    db.festivalEdition.findMany({
      where: { recordState: "CURRENT" },
      select: {
        id: true,
        year: true,
        festival: { select: { slug: true } },
        lineup: {
          where: { status: "ANNOUNCED" },
          select: { artist: { select: { id: true, name: true } } },
          orderBy: [{ billing: "asc" }, { position: "asc" }],
        },
      },
      orderBy: { festival: { slug: "asc" } },
    }),
  ]);
  const owners = artistAliasIndex(artists, { orthography: true });
  const pages = Map.groupBy(rosters, ({ editionId }) => editionId);
  return editions.flatMap(({ id, year, festival, lineup }) => {
    const sources = pages.get(id) ?? [];
    if (sources.some(({ names }) => names?.length === 0)) return [];
    const names = sources.flatMap((source) => source.names ?? []);
    const seen = new Set(names.flatMap((name) => owners(name).map((artist) => artist.id)));
    const missing = lineup.map(({ artist }) => artist).filter((artist) => !seen.has(artist.id));
    if (!missing.length || missing.length > lineup.length * (1 - LEAST_SHARE)) return [];
    return {
      id,
      slug: festival.slug,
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
