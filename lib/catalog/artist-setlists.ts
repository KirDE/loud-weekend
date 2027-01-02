import type { Database } from "../database.ts";
import type { ArtistLiveSets } from "../domain/artist.ts";
import {
  recentEvidenceSchema,
  recentShows,
  verifiedSetlistMbid,
  type RecentSetlistEvidence,
} from "./recent-setlists.ts";

const minimumShows = 3;
const minimumPlays = 2;
const maximumSongs = 10;

/** setlist.fm allows copies of its data only for short periods, also when no new check succeeds. */
export const setlistRetentionMs = 30 * 86_400_000;
export const setlistKeyPrefix = "artist-setlists:v1:";
/** A changed identity never shows the set lists of the previous one. */
export const setlistKey = (artistId: string, mbid: string) =>
  `${setlistKeyPrefix}${artistId}:${mbid}`;

/** Spellings that differ in case, accents, punctuation or a note in brackets are one song. */
const songKey = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim() || title;

/** docs/artist-setlists.md has the rules. */
export function mostPlayedLive(
  shows: Pick<RecentSetlistEvidence["shows"][number], "date" | "songs">[],
): ArtistLiveSets["mostPlayed"] {
  const counted = shows.filter(({ songs }) => songs.length);
  if (counted.length < minimumShows) return null;
  const songs = new Map<string, { name: string; shows: number }>();
  for (const show of counted) {
    // setlist.fm writes a medley as one entry: "First Song / Second Song".
    const titles = show.songs
      .flatMap((entry) => entry.split(" / "))
      .filter((title) => title.trim());
    const played = new Map(titles.map((title) => [songKey(title), title.trim()]));
    for (const [key, title] of played) {
      const song = songs.get(key) ?? { name: title, shows: 0 };
      // The shortest spelling is the title without additions such as "(Reprise)".
      if (title.length < song.name.length) song.name = title;
      songs.set(key, { ...song, shows: song.shows + 1 });
    }
  }
  const ranking = [...songs.values()]
    .filter((song) => song.shows >= minimumPlays)
    .sort((a, b) => b.shows - a.shows || a.name.localeCompare(b.name, "en"))
    .slice(0, maximumSongs);
  const dates = counted.map(({ date }) => date).sort();
  return ranking.length
    ? { from: dates[0], to: dates.at(-1)!, shows: counted.length, songs: ranking }
    : null;
}

export async function readArtistSetlists(
  slug: string,
  stored?: Database,
  now = new Date(),
): Promise<ArtistLiveSets | undefined> {
  const database = stored ?? (await import("../database.ts")).database;
  const artist = await database.orm.public.Artist.where({ slug })
    .select("id", "identityState")
    .include("identities")
    .first();
  const mbid = artist && verifiedSetlistMbid(artist);
  if (!mbid) return;
  const row = await database.orm.public.OperationalState.where({
    key: setlistKey(artist.id, mbid),
  }).first();
  const evidence = recentEvidenceSchema.safeParse(row?.payload).data;
  if (!evidence || now.getTime() - Date.parse(evidence.checkedAt) > setlistRetentionMs) return;
  const shows = recentShows(evidence, now);
  if (!shows.length) return;
  return {
    checkedAt: evidence.checkedAt,
    shows: shows.map(({ date, venue, city, url }) => ({ date, venue, city, url })),
    mostPlayed: mostPlayedLive(shows),
  };
}
