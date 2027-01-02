import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import type { Database } from "../database.ts";
import { constantSql } from "../database-values.ts";
import { isPlaylistRefreshFailure, playlistFailureCause } from "./playlist-failure.ts";
import { requestedProviders, type PlaylistProvider } from "./playlist-provider-scope.ts";

type Row = {
  provider: PlaylistProvider;
  jobId: string;
  evidence: JsonValue;
  state: JsonValue;
  stateUpdatedAt: Date;
  syncedAt: Date | null;
};

export type PlaylistRefreshFailures = Partial<
  Record<"spotify" | "youtubeMusic", true | "tooFewSongs">
>;

/** The job that counts for "providers".provider of edition e of festival f. */
export const newestPlaylistJob = constantSql(`
      SELECT j.id, p.evidence, j.status, j."retryAt",
        j."desiredPlan" IS NULL AND (p.evidence->'providers' IS NULL
          OR p.evidence->'providers' ? 'spotify') AS "needsSongList"
      FROM "CatalogPublication" p
      JOIN "CatalogPlaylistRefresh" j ON j."publicationId" = p.id AND j."festivalSlug" = f.slug
      WHERE p."festivalSlug" = f.slug AND p."editionYear" = e.year AND p."lineupChanged" = true
        AND (p.evidence IS NULL OR NOT (p.evidence ? 'providers')
          OR jsonb_typeof(p.evidence->'providers') <> 'array'
          OR (p.evidence->'providers') ? providers.provider)
      ORDER BY p."createdAt" DESC, j.id DESC
      LIMIT 1`);

export async function getPlaylistRefreshFailures(
  slug: string,
  year: number,
  stored?: Database,
): Promise<PlaylistRefreshFailures> {
  const database = stored ?? (await import("../database.ts")).database;
  const { sql } = database.raw;
  const current = sql`
    SELECT providers.provider, current_job.id AS "jobId", current_job.evidence,
      s.payload AS state, s."updatedAt" AS "stateUpdatedAt", playlist."syncedAt"
    FROM (VALUES ('spotify'), ('youtube_music')) AS providers(provider)
    JOIN "Festival" f ON f.slug = ${slug}
    JOIN "FestivalEdition" e ON e."festivalId" = f.id AND e.year = ${year}::int AND e."recordState" = 'CURRENT'
    CROSS JOIN LATERAL (${sql(newestPlaylistJob).returns("pg/text@1")}) current_job
    JOIN "OperationalState" s ON s.key = 'playlist-provider:v1:' || providers.provider || ':' || current_job.id
    LEFT JOIN "FestivalPlaylist" playlist ON playlist."editionId" = e.id AND playlist.provider = providers.provider`;
  const rows = (await database.query(
    current
      .returnsRow({
        provider: "pg/text@1",
        jobId: "pg/text@1",
        evidence: "pg/jsonb@1",
        state: "pg/jsonb@1",
        stateUpdatedAt: "pg/timestamp-date@1",
        syncedAt: "pg/timestamp-date@1",
      })
      .build(),
  )) as Row[];
  const failures: PlaylistRefreshFailures = {};
  for (const row of rows) {
    if (isConfirmedFailure(row))
      failures[row.provider === "spotify" ? "spotify" : "youtubeMusic"] =
        playlistFailureCause((row.state as { diagnostic: string }).diagnostic) === "tooFewSongs"
          ? "tooFewSongs"
          : true;
  }
  return failures;
}

function isConfirmedFailure(row: Row) {
  const { provider, jobId, evidence, stateUpdatedAt, syncedAt } = row;
  const state = row.state as Record<string, unknown> | null;
  if (!state || typeof state !== "object") return false;
  try {
    if (!requestedProviders(evidence).includes(provider)) return false;
  } catch {
    return false;
  }
  return (
    state.version === 1 &&
    state.provider === provider &&
    state.jobId === jobId &&
    (state.status === "FAILED" || state.status === "BLOCKED") &&
    typeof state.attempts === "number" &&
    Number.isSafeInteger(state.attempts) &&
    state.attempts > 0 &&
    isPlaylistRefreshFailure(state.diagnostic) &&
    (!syncedAt || stateUpdatedAt >= syncedAt)
  );
}
