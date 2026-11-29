import { z } from "zod";
import {
  withRecentSetlists,
  RecentSetlistRateLimit,
  NoRecentSetlistTracks,
} from "@/lib/catalog/recent-setlists";
import { db } from "@/lib/db";
import { error, requireUser } from "@/lib/api";
import { spotifyAccessToken, spotifyEndpoints } from "@/lib/spotify";
import {
  createSelectionPlaylist,
  SelectionPlaylistRateLimit,
  SelectionPlaylistWriteUnconfirmed,
} from "@/lib/selection-playlist";
import { playlistDepths } from "@/lib/playlist-depth";
import { selectionArtists } from "@/lib/catalog/selection-artists";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const payload = z.object({
  artists: z.array(z.string().trim().min(1).max(200)).min(1).max(250),
  depth: z.enum(playlistDepths).optional(),
  festivals: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
});

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Sign in before creating a playlist.", 401);
  const parsed = payload.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return error("Select at least one valid festival lineup.", 400);
  const connection = await db.spotifyConnection.findUnique({ where: { userId: user.id } });
  if (!connection) return error("Connect Spotify before creating a playlist.", 409);
  try {
    const resolved = await selectionArtists(db, parsed.data.artists);
    const canonicalArtists =
      parsed.data.depth === "recent" ? await withRecentSetlists(db, resolved) : resolved;
    const token = await spotifyAccessToken(connection.encryptedRefreshToken);
    return Response.json(
      await createSelectionPlaylist({
        token,
        spotifyUserId: connection.spotifyUserId,
        ...parsed.data,
        canonicalArtists,
        request: (url, init) => {
          const target = new URL(url);
          if (target.origin !== "https://api.spotify.com")
            throw new Error("Unexpected Spotify endpoint");
          return fetch(spotifyEndpoints().api + target.pathname + target.search, init);
        },
      }),
    );
  } catch (cause) {
    if (cause instanceof NoRecentSetlistTracks)
      return Response.json(
        {
          error: "No verified recent-setlist matches; export your artist list.",
          code: "recent_unavailable",
        },
        { status: 409 },
      );
    if (cause instanceof RecentSetlistRateLimit)
      return Response.json(
        { error: "Setlist provider limit reached before creation.", code: "setlist_rate_limited" },
        { status: 429 },
      );
    if (cause instanceof SelectionPlaylistRateLimit)
      return error("Spotify request limit reached before creation.", 429);
    if (cause instanceof SelectionPlaylistWriteUnconfirmed)
      return Response.json(
        {
          error: "Check Spotify before retrying; the playlist may already exist.",
          code: "write_unconfirmed",
        },
        { status: 502 },
      );
    console.error("selection_playlist_failed", {
      userId: user.id,
      message: cause instanceof Error ? cause.message : "unknown",
    });
    return error(
      "Spotify could not create the playlist. Your selection is still saved; retry or export the fallback list.",
      502,
    );
  }
}
