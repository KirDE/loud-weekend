import type { YoutubePlan } from "../../lib/catalog/youtube-playlist-queue.ts";

export const playlistId = "PLsynthetic001";
export const url = `https://music.youtube.com/playlist?list=${playlistId}`;

export const youtubePlan = (slug: string): YoutubePlan => ({
  slug,
  editionYear: 2027,
  expectedUrl: "",
  title: "Festival",
  description: "Description",
  videoIds: ["00000000001", "00000000002"],
  artists: 1,
  sourceTracks: 2,
});

export function largeYoutubePlan(plan: YoutubePlan, count: number): YoutubePlan {
  const videoIds = Array.from({ length: count }, (_, i) => String(i).padStart(11, "0"));
  const artists = Math.ceil(count / 5);
  return {
    ...plan,
    expectedUrl: url,
    sourceTracks: count,
    artists,
    eligibleArtists: artists,
    videoIds,
    matches: videoIds.map((videoId, i) => ({
      artist: `Act ${Math.floor(i / 5)}`,
      title: `Song ${i}`,
      source: null,
      videoId,
    })),
  };
}
