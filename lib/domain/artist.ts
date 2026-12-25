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

export type ArtistProfile = {
  name: string;
  slug: string;
  aliases: string[];
  origin?: string;
  genres: string[];
  biography?: string;
  image?: { url: string; alt: string; width: number; height: number };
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
  /** Read for the artist page only. */
  repertoire?: ArtistRepertoire;
  recentSetlists: { date: string; venue: string; url: string }[];
  provenance: { field: string; source: ArtistSource; url: string; checkedAt: string }[];
  /** Last completed enrichment check, only for an artist with a verified MusicBrainz identity. */
  profileCheckedAt?: string;
};
