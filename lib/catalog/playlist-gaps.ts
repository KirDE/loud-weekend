import type { Database } from "../database.ts";
import type { Festival, PlaylistStatus } from "../domain/festival.ts";
import { hasAnnouncedLineup } from "../festival-lineup.ts";
import { playlistFailureCause, type PlaylistFailureCause } from "./playlist-failure.ts";
import type { PlaylistProvider } from "./playlist-provider-scope.ts";
import { newestPlaylistJob } from "./playlist-refresh-readback.ts";
import { isProviderPaused } from "./provider-pause.ts";

type ProviderState = { status: string; diagnostic?: string; retryAt?: string | null } | null;
type Row = {
  slug: string;
  year: number;
  provider: PlaylistProvider;
  artistsSince: Date | null;
  jobStatus: string | null;
  jobRetryAt: Date | null;
  needsSongList: boolean | null;
  own: ProviderState;
  spotify: ProviderState;
};

export type PlaylistGapReason = PlaylistFailureCause | "noJob" | "held" | "notStored";
export type PlaylistGap = Pick<Row, "slug" | "year" | "provider"> & {
  name: string;
  artistsSince?: string;
  reason: PlaylistGapReason;
  /** YouTube Music starts from the Spotify song list. The other fields then describe Spotify. */
  waitsForSpotify: boolean;
  diagnostic?: string;
  retryAt?: string;
};

/** Current festivals whose artists have been published for more than seven days without a playlist. */
export async function readPlaylistGaps(
  database: Database,
  { festivals, playlists }: { festivals: Festival[]; playlists: Record<string, PlaylistStatus> },
): Promise<PlaylistGap[]> {
  // Without a line-up publication the date is unknown, and no job can exist either.
  const { sql } = database.raw;
  const editions = sql`
    SELECT f.slug, e.year, providers.provider, published."artistsSince", job.status::text AS "jobStatus",
      job."retryAt" AS "jobRetryAt", job."needsSongList", own.payload AS own, spotify.payload AS spotify
    FROM "FestivalEdition" e
    JOIN "Festival" f ON f.id = e."festivalId"
    CROSS JOIN (VALUES ('spotify'), ('youtube_music')) AS providers(provider)
    CROSS JOIN LATERAL (
      SELECT min(p."createdAt") AS "artistsSince" FROM "CatalogPublication" p
      WHERE p."festivalSlug" = f.slug AND p."editionYear" = e.year AND p."lineupChanged" = true
    ) published
    LEFT JOIN LATERAL (${sql(newestPlaylistJob).returns("pg/text@1")}) job ON true
    LEFT JOIN "OperationalState" own
      ON own.key = 'playlist-provider:v1:' || providers.provider || ':' || job.id
    LEFT JOIN "OperationalState" spotify ON spotify.key = 'playlist-provider:v1:spotify:' || job.id
    WHERE e."recordState" = 'CURRENT' AND (published."artistsSince" IS NULL OR
      published."artistsSince" < (clock_timestamp() AT TIME ZONE 'UTC') - interval '7 days')
    ORDER BY f.name, f.slug, providers.provider`;
  const rows = (await database.query(
    editions
      .returnsRow({
        slug: "pg/text@1",
        year: "pg/int4@1",
        provider: "pg/text@1",
        artistsSince: "pg/timestamp-date@1",
        jobStatus: "pg/text@1",
        jobRetryAt: "pg/timestamp-date@1",
        needsSongList: "pg/bool@1",
        own: "pg/jsonb@1",
        spotify: "pg/jsonb@1",
      })
      .build(),
  )) as Row[];
  const paused = {
    spotify: await isProviderPaused(database, "spotify"),
    youtube_music: await isProviderPaused(database, "youtube_music"),
  };
  return rows.flatMap((row) => {
    const { slug, year, provider } = row;
    const item = festivals.find((entry) => entry.slug === slug && entry.editionYear === year);
    const managed = playlists[slug]?.[provider === "spotify" ? "spotifyUrl" : "youtubeMusicUrl"];
    if (!item || !hasAnnouncedLineup(item) || item.reviewedPlaylistLinks?.[provider] || managed)
      return [];
    const waitsForSpotify = provider === "youtube_music" && !!row.needsSongList && !row.own;
    const state = waitsForSpotify ? row.spotify : row.own;
    const reason = gapReason(row, state, paused[waitsForSpotify ? "spotify" : provider]);
    return [
      {
        slug,
        year,
        provider,
        name: item.name,
        artistsSince: row.artistsSince?.toISOString(),
        reason,
        waitsForSpotify,
        diagnostic: state?.diagnostic,
        retryAt: (reason !== "held" && state?.retryAt) || undefined,
      },
    ];
  });
}

function gapReason(row: Row, state: ProviderState, paused: boolean): PlaylistGapReason {
  if (!row.jobStatus) return "noJob";
  if (row.jobStatus === "FAILED" && !row.jobRetryAt) return "held";
  if (row.jobStatus === "SUCCEEDED" || state?.status === "SUCCEEDED") return "notStored";
  const failed = state?.status === "FAILED" || state?.status === "BLOCKED";
  const cause = failed ? playlistFailureCause(state.diagnostic) : "waiting";
  return cause === "waiting" && paused ? "providerLimit" : cause;
}
