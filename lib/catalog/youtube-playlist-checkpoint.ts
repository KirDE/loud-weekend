import { coverageEvidence } from "../playlist-coverage.ts";
import type { Database } from "../database.ts";
import { publishArtistRepertoires, youtubeChoices } from "./artist-repertoire.ts";
import { playlistBinding, withPlaylistRefreshLease, type PlaylistLease } from "./playlist-queue.ts";
import {
  YOUTUBE_URL,
  validateYoutubePlan,
  assertYoutubeScope,
  availableYoutubePlan,
  type YoutubeState,
  type YoutubeProgress,
} from "./youtube-playlist-queue.ts";
export type YoutubePlaylistResult = {
  url: string;
  expectedUrl?: string;
  artists: number;
  tracks: number;
};

/** Publish only the verified result of this generation's YouTube operation. */
export async function publishYoutubeCheckpoint(
  database: Database,
  claim: PlaylistLease,
  result: YoutubePlaylistResult,
) {
  return withPlaylistRefreshLease(database, claim, async (tx) => {
    const { CatalogPlaylistRefresh, FestivalPlaylist } = tx.orm.public;
    const row = await CatalogPlaylistRefresh.where({ id: claim.id })
      .select("youtubePlan", "youtubeProgress", "youtubeState")
      .firstOrThrow();
    const plan = row.youtubePlan;
    validateYoutubePlan(plan);
    const expected = result.expectedUrl ?? result.url;
    const publication = await assertYoutubeScope(tx, claim, expected);
    const progress = row.youtubeProgress as YoutubeProgress | null,
      state = row.youtubeState as YoutubeState | null;
    const available = availableYoutubePlan(plan, state, claim.id);
    if (
      plan.slug !== claim.festivalSlug ||
      plan.editionYear !== publication.editionYear ||
      plan.expectedUrl !== expected ||
      !YOUTUBE_URL.test(result.url) ||
      result.tracks !== available.videoIds.length ||
      result.artists !== plan.artists ||
      !progress?.complete ||
      progress.verifiedTracks !== result.tracks ||
      state?.pendingInsert ||
      state?.pendingMetadata
    )
      throw Error("Incomplete YouTube publication");
    if (
      expected !== result.url &&
      (!["", "NEW"].includes(expected) ||
        !state?.sent ||
        result.url !== `https://music.youtube.com/playlist?list=${state.playlistId}`)
    )
      throw Error("Unverified YouTube creation");
    const { festivalSlug } = claim;
    const { editionId, playlist } = await playlistBinding(
      tx,
      festivalSlug,
      publication.editionYear,
      "youtube_music",
    );
    const bindingUrl = playlist?.url ?? "";
    // assertYoutubeScope already proved any create-to-bound transition from
    // the same edition's durable creation identity, under this lease.
    if (bindingUrl !== expected && bindingUrl !== result.url)
      throw Error("YouTube binding changed");
    const syncedAt = new Date();
    const data = {
      url: result.url,
      artistCount: available.artists,
      trackCount: result.tracks,
      syncedAt,
      coverageEvidence:
        available.eligibleArtists === undefined
          ? null
          : coverageEvidence(
              {
                matchedArtists: available.artists,
                eligibleArtists: available.eligibleArtists,
                ...(available.unmatchedReasons && { unmatchedReasons: available.unmatchedReasons }),
              },
              syncedAt,
            ),
    };
    if (playlist) {
      const updated = await FestivalPlaylist.where({
        id: playlist.id,
        url: bindingUrl,
      }).updateAndCount(data);
      if (updated !== 1) throw Error("YouTube binding changed");
    } else await FestivalPlaylist.create({ editionId, provider: "youtube_music", ...data });
    await publishArtistRepertoires(tx, {
      edition: { id: editionId, year: publication.editionYear, festivalSlug },
      provider: "youtube_music",
      choices: youtubeChoices(available),
      checkedAt: syncedAt,
    });
  });
}
