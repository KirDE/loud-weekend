import { coverageEvidence, spotifyCoverageCounts } from "../playlist-coverage.ts";
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import type { Database } from "../database.ts";
import { publishArtistRepertoires, spotifyChoices } from "./artist-repertoire.ts";
import {
  assertSpotifyPlanCurrent,
  playlistBinding,
  withPlaylistRefreshLease,
  type PlaylistLease,
} from "./playlist-queue.ts";

export type ProviderPlaylistResult = {
  url: string;
  artists: number;
  tracks: number;
  expectedUrl?: string;
};

/** Publish a fully read-back Spotify result even while YouTube awaits quota.
 * Keep the same durable track plan and verified creation ID on every retry.
 * This checkpoint never marks the two-provider job complete.
 */
export async function publishSpotifyCheckpoint(
  database: Database,
  claim: PlaylistLease,
  result: ProviderPlaylistResult,
): Promise<ProviderPlaylistResult> {
  if (
    !/^https:\/\/open\.spotify\.com\/playlist\/[A-Za-z0-9]{22}$/.test(result.url) ||
    !Number.isSafeInteger(result.tracks) ||
    result.tracks < 1 ||
    !Number.isSafeInteger(result.artists) ||
    result.artists < 1
  )
    throw new Error("Invalid Spotify read-back");
  return withPlaylistRefreshLease(database, claim, async (tx) => {
    await assertSpotifyPlanCurrent(tx, claim);
    const { CatalogPlaylistRefresh, CatalogPublication, FestivalPlaylist } = tx.orm.public;
    const { festivalSlug } = claim;
    const { editionYear } = await CatalogPublication.where({ id: claim.publicationId })
      .select("editionYear")
      .firstOrThrow();
    const job = CatalogPlaylistRefresh.where({ id: claim.id });
    const row = await job.select("desiredPlan", "spotifyCreation").firstOrThrow();
    const plan = row.desiredPlan as Record<string, JsonValue> | null;
    const expected = result.expectedUrl ?? result.url;
    if (
      !plan ||
      plan.edition_year !== editionYear ||
      plan.track_count !== result.tracks ||
      plan.artists_count !== result.artists ||
      !Array.isArray(plan.track_uris) ||
      plan.track_uris.length !== result.tracks ||
      plan.playlist_url !== (["", "NEW"].includes(expected) ? "" : expected)
    )
      throw new Error("Spotify checkpoint plan mismatch");
    const { editionId, playlist } = await playlistBinding(tx, festivalSlug, editionYear, "spotify");
    if ((playlist?.url ?? "") !== expected)
      throw new Error("Playlist binding changed during checkpoint");
    if (expected !== result.url) {
      const creation = row.spotifyCreation as { sent?: boolean; playlistId?: string } | null;
      if (
        !["", "NEW"].includes(expected) ||
        !creation?.sent ||
        result.url !== `https://open.spotify.com/playlist/${creation.playlistId}`
      )
        throw new Error("Unverified Spotify checkpoint creation");
    }
    const syncedAt = new Date();
    const counts = spotifyCoverageCounts(plan);
    const data = {
      url: result.url,
      artistCount: result.artists,
      trackCount: result.tracks,
      syncedAt,
      coverageEvidence: counts ? coverageEvidence(counts, syncedAt) : null,
    };
    if (playlist) {
      const updated = await FestivalPlaylist.where({
        id: playlist.id,
        url: expected,
      }).updateAndCount(data);
      if (updated !== 1) throw new Error("Playlist binding changed during checkpoint");
    } else await FestivalPlaylist.create({ editionId, provider: "spotify", ...data });
    await publishArtistRepertoires(tx, {
      edition: { id: editionId, year: editionYear, festivalSlug },
      provider: "spotify",
      choices: spotifyChoices(plan),
      checkedAt: syncedAt,
    });
    // Only normalize binding metadata after the provider read-back. Track URIs,
    // artist choices and the YouTube plan remain exactly as originally staged.
    await job.updateAll({
      desiredPlan: {
        ...plan,
        playlist_url: result.url,
        playlist_id: result.url.split("/").at(-1)!,
      },
    });
    return { ...result, expectedUrl: result.url };
  });
}
