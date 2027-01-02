import { z } from "zod";
import {
  withRecentSetlists,
  RecentSetlistRateLimit,
  NoRecentSetlistTracks,
} from "@/lib/catalog/recent-setlists";
import { readBoundedJson } from "@/lib/bounded-json";
import { database } from "@/lib/database";
import { error, requireUser } from "@/lib/api";
import {
  spotifyAccessToken,
  spotifyDeadline,
  spotifyEndpoints,
  SpotifyReconnectRequired,
  SpotifyUnavailable,
} from "@/lib/spotify";
import {
  createSelectionPlaylist,
  SelectionPlaylistNoTracks,
  SelectionPlaylistRateLimit,
  SelectionPlaylistRefused,
  SelectionPlaylistWriteUnconfirmed,
} from "@/lib/selection-playlist";
import { playlistDepths } from "@/lib/playlist-depth";
import { selectionArtists } from "@/lib/catalog/selection-artists";
import { getCatalog } from "@/lib/catalog/repository";
import { repertoireEditionSchema } from "@/lib/catalog/spotify-repertoire";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import {
  maxPlaylistArtists,
  maxPlaylistFestivals,
  playlistArtistSlug,
} from "@/lib/playlist-selection";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

// The longest valid selection stays below this size.
const maxBodyBytes = 256 * 1024;
const label = z.string().trim().min(1).max(200);
const depth = z.enum(playlistDepths).optional();
const payload = z.union([
  z
    .object({
      artistSlugs: z.array(z.string().regex(playlistArtistSlug)).min(1).max(maxPlaylistArtists),
      editions: z.array(repertoireEditionSchema).min(1).max(maxPlaylistFestivals),
      depth,
    })
    .strict(),
  z.object({
    artistSlugs: z.never().optional(),
    editions: z.never().optional(),
    artists: z.array(label).min(1).max(maxPlaylistArtists),
    festivals: z.array(label).min(1).max(maxPlaylistFestivals),
    depth,
  }),
]);

async function verifyPlaylistEditions(
  editions: z.infer<typeof repertoireEditionSchema>[],
  slugs: string[],
) {
  const { festivals, discoveryLineups } = await getCatalog();
  const currentBySlug = new Map(festivals.map((f) => [f.slug, f]));
  const names = new Map<string, string>();
  const roster = new Set<string>();
  for (const { festivalSlug, editionYear } of editions) {
    const key = `${festivalSlug}:${editionYear}`;
    const festival = currentBySlug.get(festivalSlug);
    if (!festival || festival.editionYear !== editionYear || editionOnHiatus(festival)) return null;
    names.set(key, festival.name);
    for (const slug of discoveryLineups.artistSlugsByFestival[festivalSlug] ?? []) roster.add(slug);
  }
  return slugs.every((slug) => roster.has(slug)) ? [...names.values()] : null;
}

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Sign in before creating a playlist.", 401);
  const parsed = payload.safeParse((await readBoundedJson(request, maxBodyBytes)).value);
  if (!parsed.success) return error("Select at least one valid festival lineup.", 400);
  const connection = await database.orm.public.SpotifyConnection.where({ userId: user.id }).first();
  const needsSpotify = () =>
    Response.json(
      { error: "Connect Spotify before creating a playlist.", code: "spotify_connection_required" },
      { status: 409 },
    );
  if (!connection) return needsSpotify();
  try {
    const input = parsed.data;
    const slugs = input.artistSlugs ? [...new Set(input.artistSlugs)] : null;
    const festivals = input.editions
      ? await verifyPlaylistEditions(input.editions, slugs ?? [])
      : input.festivals;
    if (!festivals) return error("Refresh the planner and select a current festival lineup.", 400);
    const artists = slugs ?? ("artists" in input ? input.artists : []);
    const resolved = await selectionArtists(database, slugs ? { slugs } : artists);
    const canonicalArtists =
      input.depth === "recent" ? await withRecentSetlists(database, resolved) : resolved;
    const token = await spotifyAccessToken(connection.encryptedRefreshToken);
    return Response.json(
      await createSelectionPlaylist({
        token,
        artists,
        festivals,
        depth: input.depth,
        canonicalArtists,
        request: (url, init) => {
          const target = new URL(url);
          if (target.origin !== "https://api.spotify.com")
            throw new Error("Unexpected Spotify endpoint");
          return fetch(spotifyEndpoints().api + target.pathname + target.search, {
            ...init,
            signal: spotifyDeadline(),
          });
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
    if (cause instanceof SpotifyReconnectRequired) return needsSpotify();
    if (cause instanceof SpotifyUnavailable)
      return Response.json({ code: "spotify_unavailable" }, { status: 503 });
    console.error("selection_playlist_failed", {
      userId: user.id,
      message: cause instanceof Error ? cause.message : "unknown",
    });
    if (cause instanceof SelectionPlaylistRefused)
      return Response.json(
        { error: "Spotify refused; no playlist was created.", code: "creation_refused" },
        { status: 502 },
      );
    if (cause instanceof SelectionPlaylistNoTracks)
      return Response.json(
        { error: "No suitable track for any selected artist.", code: "no_suitable_tracks" },
        { status: 409 },
      );
    return error(
      "Spotify could not create the playlist. Your selection is still saved; retry or export the fallback list.",
      502,
    );
  }
}
