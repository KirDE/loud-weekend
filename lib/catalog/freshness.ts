import type { DatabaseReader } from "../database.ts";

export function latestDate(values: Iterable<string | undefined>): string | undefined {
  let latest: string | undefined;
  for (const value of values) {
    if (value && (!latest || value > latest)) latest = value;
  }
  return latest;
}

type SourceCheck = {
  editionId: string;
  checkedAt: Date | null;
  stale: boolean;
};

export async function readFreshnessEvidence(db: DatabaseReader, now: Date) {
  const publications = await db.orm.public.CatalogPublication.where((row) => row.createdAt.lte(now))
    // A playlist request has a receipt without fields and changes nothing in the catalogue.
    .where((row) => db.raw.sql`cardinality(${row.fields}) > 0`.returns("pg/bool@1"))
    .groupBy("festivalSlug", "editionYear")
    .aggregate((row) => ({ publishedAt: row.max("createdAt") }));
  // Lease success also covers review-only and empty extractions. Require persisted,
  // unambiguous proof for this edition: docs/ingestion-health.md#public-source-checks.
  const checks: SourceCheck[] = await db.query(
    db.raw.sql`
      SELECT e.id AS "editionId", verified."checkedAt",
             (s."consecutiveFailures" > 0 OR s."deprecatedAt" IS NOT NULL OR
              COALESCE(verified."checkedAt" + make_interval(secs => s."cadenceSeconds")
                       <= (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'), false)) AS stale
      FROM "FestivalSource" s
      JOIN "FestivalEdition" e ON e.id = s."editionId" AND e.year = s."editionYear"
      JOIN "Festival" f ON f.id = e."festivalId"
                       AND f.id = s."festivalId" AND f.slug = s."festivalSlug"
      LEFT JOIN LATERAL (
        SELECT a."endedAt" AS "checkedAt"
        FROM "IngestionAttempt" a
        LEFT JOIN "ImporterRecipeCaptureRun" r ON r.id = a."recipeCaptureId"
        LEFT JOIN "IngestionCandidate" c ON c."attemptId" = a.id AND c."festivalSlug" = f.slug
        WHERE a."festivalSlug" = f.slug AND a."requestedUrl" = s.url
          AND (a."recipeCaptureId" IS NULL OR r."sourceId" = s.id)
          AND a."endedAt" <= (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          AND ((
            a."httpStatus" BETWEEN 200 AND 299
            AND a.status IN ('UNCHANGED', 'PUBLISHABLE') AND c."reviewState" <> 'REJECTED'
            AND c.normalized->'observedEditionYears' = jsonb_build_array(e.year)
            AND EXISTS (
              SELECT 1 FROM "IngestionEvidence" ev
              WHERE ev."candidateId" = c.id AND ev."observedAt" <= a."endedAt"
            )
          ) OR (
            -- Acceptance verified the sealed capture for the edition of the candidate again.
            a.status = 'REVIEW' AND a.error IS NULL AND r.id IS NOT NULL
            AND c."reviewState" IN ('APPROVED', 'PUBLISHED') AND c."sourceYear" = e.year
          ) OR (
            -- Unchanged dates have a worker acknowledgement and no candidate.
            a.status = 'UNCHANGED' AND EXISTS (
              SELECT 1 FROM "AdminAuditEntry" ack
              WHERE ack.action = 'ingestion.recipe.acknowledge-dates' AND ack.target = a.id
                AND ack."createdAt" = a."endedAt" AND ack.metadata->'expectedYear' = to_jsonb(e.year)
            )
          ))
        ORDER BY a."endedAt" DESC
        LIMIT 1
      ) verified ON true
      WHERE s.enabled AND s."refreshPolicy" <> 'archived' AND e."recordState" = 'CURRENT'
    `
      .returnsRow({
        editionId: "pg/text@1",
        checkedAt: { codecId: "pg/timestamp-date@1", nullable: true },
        stale: "pg/bool@1",
      })
      .build(),
  );
  const publishedByEdition = new Map(
    publications.map((row) => [
      editionKey(row.festivalSlug, row.editionYear),
      row.publishedAt?.toISOString(),
    ]),
  );
  const checksByEdition = new Map<string, SourceCheck[]>();
  for (const check of checks) {
    const existing = checksByEdition.get(check.editionId) ?? [];
    existing.push(check);
    checksByEdition.set(check.editionId, existing);
  }
  return { publishedByEdition, checksByEdition };
}

export function editionKey(slug: string, year: number): string {
  return `${slug}:${year}`;
}
