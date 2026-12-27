import type { Language } from "../language-preference.ts";

export type ArtistSource =
  "official" | "spotify" | "musicbrainz" | "wikidata" | "setlist.fm" | "wikimedia";

/** The enrichment job compares a resolved profile with MusicBrainz again after this time. */
export const profileCheckDays = 90;

export type RepertoireSong = {
  title: string;
  /** Null when the provider has no verified match for this song. */
  trackId: string | null;
  reason: "recent_setlist" | "top_track" | "reviewed_release";
};

export type ArtistRepertoire = Partial<
  Record<"spotify" | "youtube_music", { checkedAt: string; songs: RepertoireSong[] }>
>;

/** The set list job reads an artist again after this time, and the artist page says so. */
export const setlistCheckDays = 7;

export type ArtistLiveSets = {
  checkedAt: string;
  shows: ArtistProfile["recentSetlists"];
  /** Null when too few recent shows have a set list with counted songs. */
  mostPlayed: {
    from: string;
    to: string;
    shows: number;
    songs: { name: string; shows: number }[];
  } | null;
};

/** A free picture from Wikimedia Commons and the first sentences of the Wikipedia articles. */
export type ArtistMedia = {
  picture: {
    url: string;
    width: number;
    height: number;
    author: string | null;
    license: string;
    licenseUrl: string | null;
    sourceUrl: string;
  } | null;
  texts: Partial<Record<Language, { text: string; title: string; sourceUrl: string }>>;
};

export type ArtistProfile = {
  name: string;
  slug: string;
  aliases: string[];
  origin?: string;
  genres: string[];
  biography?: string;
  identities: { spotify?: string; musicbrainz?: string; setlistFm?: string };
  identityState: "linked" | "ambiguous" | "unresolved" | "retryable";
  links: { label: string; url: string; source: ArtistSource; verified: boolean }[];
  spotifyStats?: {
    popularity: number | null;
    followers: number | null;
    checkedAt: string;
    artistId: string;
    sourceUrl: string;
  } | null;
  topTracks: string[];
  recentSetlists: { date: string; venue: string; city?: string; url: string }[];
  /** These are read for the artist page only. */
  media?: ArtistMedia;
  repertoire?: ArtistRepertoire;
  liveSets?: ArtistLiveSets;
  provenance: { field: string; source: ArtistSource; url: string; checkedAt: string }[];
  /** Last completed enrichment check, only for an artist with a verified MusicBrainz identity. */
  profileCheckedAt?: string;
};
