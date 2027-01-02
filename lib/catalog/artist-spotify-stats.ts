import { verifiedSpotifyArtistId } from "../artist-spotify-identity.ts";
import type { Database, DatabaseReader } from "../database.ts";
import { retryAfterMs } from "../notification-retry.ts";
import { type Lease, requireLease } from "./operational-state.ts";

export function parseSpotifyArtistStats(raw: unknown, id: string) {
  const value = raw as {
    id?: string;
    type?: string;
    popularity?: unknown;
    followers?: { total?: unknown };
  } | null;
  if (!value || value.id !== id || value.type !== "artist")
    throw new Error("spotify_artist_identity_mismatch");
  const integer = (n: unknown, max: number) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max ? n : null;
  return {
    popularity: integer(value.popularity, 100),
    followers: integer(value.followers?.total, Number.MAX_SAFE_INTEGER),
  };
}

const refused = (response: Response) =>
  new Error("spotify_stats_unavailable", {
    cause: { retryAfterMs: retryAfterMs(response.headers.get("retry-after"), Date.now()) },
  });

// Lazy client-credentials token; never search for or bind an artist by name.
// Failures (including forbidden/unavailable endpoints) leave the last snapshot.
export function spotifyArtistFetcher(
  fetcher: typeof fetch = fetch,
  configuration = () => ({
    clientId: process.env.SPOTIFY_CLIENT_ID,
    secret: process.env.SPOTIFY_CLIENT_SECRET,
  }),
) {
  let token: string | undefined;
  let expiresAt = 0;
  let unavailable = false;
  const fetchArtist = async (id: string) => {
    if (!token || Date.now() >= expiresAt) {
      const { clientId, secret } = configuration();
      if (!clientId || !secret) throw new Error("spotify_stats_unavailable");
      const response = await fetcher("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
        signal: AbortSignal.timeout(30_000),
        cache: "no-store",
      });
      if (!response.ok) throw refused(response);
      const payload = (await response.json()) as { access_token?: string; expires_in?: number };
      if (!payload.access_token) throw new Error("spotify_stats_unavailable");
      token = payload.access_token;
      expiresAt = Date.now() + Math.max(0, (payload.expires_in ?? 3600) - 60) * 1000;
    }
    const response = await fetcher(`https://api.spotify.com/v1/artists/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
      cache: "no-store",
    });
    if (!response.ok) {
      if (response.status === 401) token = undefined;
      // A removed/mistyped artist ID affects this artist, not the entire batch.
      if (response.status === 404) throw new Error("spotify_artist_not_found");
      throw refused(response);
    }
    return response.json();
  };
  return async (id: string) => {
    if (unavailable) throw new Error("spotify_stats_unavailable");
    try {
      return await fetchArtist(id);
    } catch (error) {
      const notFound = (error as Error).message === "spotify_artist_not_found";
      if (!notFound) unavailable = true;
      const cause = (error as Error).cause as { retryAfterMs?: number } | undefined;
      // Tells a batch whether requests for other artists can still succeed, and the wait asked for.
      throw new Error("spotify_stats_unavailable", {
        cause: { continueBatch: notFound, retryAfterMs: cause?.retryAfterMs },
      });
    }
  };
}

export async function refreshSpotifyArtistStats({
  database,
  lease,
  slug,
  fetchArtist,
  now = () => new Date(),
}: {
  database: Database;
  lease: Lease;
  slug: string;
  fetchArtist: (id: string) => Promise<unknown>;
  now?: () => Date;
}) {
  if (lease.key !== "artist-enrichment") throw new Error("Invalid enrichment lease key");
  const readArtist = ({ orm }: DatabaseReader) =>
    orm.public.Artist.where({ slug }).include("identities").include("links").first();
  const artist = await readArtist(database);
  const id = artist && verifiedSpotifyArtistId(artist);
  if (!artist || !id) return "unverified";
  const checkedAt = now();
  let stats;
  try {
    stats = parseSpotifyArtistStats(await fetchArtist(id), id);
  } catch {
    return "unavailable";
  }
  return database.transaction(
    async (tx) => {
      const { Artist, ArtistIdentity } = tx.orm.public;
      await requireLease(tx, lease);
      const current = await readArtist(tx);
      if (!current || current.id !== artist.id || verifiedSpotifyArtistId(current) !== id)
        return "unverified";
      const owner = await ArtistIdentity.where({ provider: "spotify", externalId: id }).first();
      if (!owner || owner.artistId !== current.id) return "unverified";
      if (current.spotifyStatsCheckedAt && current.spotifyStatsCheckedAt >= checkedAt)
        return "older";
      await Artist.where({ id: current.id }).updateAll({
        spotifyPopularity: stats.popularity,
        spotifyFollowers: stats.followers === null ? null : BigInt(stats.followers),
        spotifyStatsCheckedAt: checkedAt,
        spotifyStatsArtistId: id,
        spotifyStatsSourceUrl: `https://api.spotify.com/v1/artists/${id}`,
      });
      // The lease can also end while this transaction runs.
      await requireLease(tx, lease);
      return "updated";
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}
