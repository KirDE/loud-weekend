import type { PrismaClient } from "@prisma/client";
import { databaseOf } from "../database.ts";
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
  db: PrismaClient,
  { festivals, playlists }: { festivals: Festival[]; playlists: Record<string, PlaylistStatus> },
): Promise<PlaylistGap[]> {
  // Without a line-up publication the date is unknown, and no job can exist either.
  const rows = await db.$queryRaw<Row[]>`
    SELECT f.slug, e.year, providers.provider, published."artistsSince", job.status AS "jobStatus",
      job."retryAt" AS "jobRetryAt", job."needsSongList", own.payload AS own, spotify.payload AS spotify
    FROM "FestivalEdition" e
    JOIN "Festival" f ON f.id = e."festivalId"
    CROSS JOIN (VALUES ('spotify'), ('youtube_music')) AS providers(provider)
    CROSS JOIN LATERAL (
      SELECT min(p."createdAt") AS "artistsSince" FROM "CatalogPublication" p
      WHERE p."festivalSlug" = f.slug AND p."editionYear" = e.year AND p."lineupChanged" = true
    ) published
    LEFT JOIN LATERAL (${newestPlaylistJob}) job ON true
    LEFT JOIN "OperationalState" own
      ON own.key = 'playlist-provider:v1:' || providers.provider || ':' || job.id
    LEFT JOIN "OperationalState" spotify ON spotify.key = 'playlist-provider:v1:spotify:' || job.id
    WHERE e."recordState" = 'CURRENT' AND (published."artistsSince" IS NULL OR
      published."artistsSince" < (clock_timestamp() AT TIME ZONE 'UTC') - interval '7 days')
    ORDER BY f.name, f.slug, providers.provider`;
  const database = databaseOf(db);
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
