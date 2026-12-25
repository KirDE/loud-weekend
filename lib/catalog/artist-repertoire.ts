/** The songs that the festival playlists use, as one list per artist and provider for the artist page. */
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { ArtistRepertoire, RepertoireSong } from "../domain/artist.ts";
import { spotifyCoverageCounts, spotifyUnmatchedReason } from "../playlist-coverage.ts";
import type { PlaylistProvider } from "./playlist-provider-scope.ts";
import {
  repertoireBindingKey,
  trackPolicyKey,
  type RepertoireEdition,
} from "./spotify-repertoire.ts";
import type { YoutubePlan } from "./youtube-playlist-queue.ts";

const songList: z.ZodType<RepertoireSong[]> = z.array(
  z.object({
    title: z.string().min(1),
    trackId: z
      .string()
      .regex(/^(?:[A-Za-z0-9]{22}|[A-Za-z0-9_-]{11})$/)
      .nullable(),
    reason: z.enum(["recent_setlist", "top_track", "reviewed_release"]),
  }),
);
// The planner names its source of each song in the frozen report.
const reasons: Record<string, RepertoireSong["reason"]> = {
  "setlist.fm": "recent_setlist",
  "repertoire-setlist": "recent_setlist",
  "spotify-fallback": "top_track",
  "repertoire-fallback": "reviewed_release",
};

/** `artist` is the name in the lineup. An empty list means: searched completely, nothing eligible. */
type Choice = { artist: string; songs: unknown[] };
type ReportEntry = { artist: string; count: number; choice_log?: Record<string, unknown>[] };

export function spotifyChoices(plan: Record<string, unknown>): Choice[] {
  const uris = plan.track_uris;
  if (!Array.isArray(uris) || uris.length !== plan.track_count || !spotifyCoverageCounts(plan))
    return [];
  let position = 0;
  return (plan.report as ReportEntry[]).flatMap((entry) => {
    const tracks = uris.slice(position, (position += entry.count));
    const chosen = (entry.choice_log ?? []).filter((choice) => !choice.skip);
    if (chosen.length !== entry.count) return [];
    // After a failed lookup, or when another act used the song, the previous list stays.
    if (!entry.count && spotifyUnmatchedReason(entry) !== "noEligibleTrack") return [];
    const songs = chosen.map((choice, index) => ({
      title: choice.name ?? choice.matched,
      trackId: String(tracks[index]).replace("spotify:track:", ""),
      reason: reasons[String(choice.source)],
    }));
    return [{ artist: entry.artist, songs }];
  });
}

export function youtubeChoices({ matches = [] }: YoutubePlan): Choice[] {
  return [...Map.groupBy(matches, ({ artist }) => artist)].map(([artist, songs]) => ({
    artist,
    songs: songs.map(({ title, videoId, source }) => ({
      title,
      trackId: videoId,
      reason: reasons[String(source)],
    })),
  }));
}

const ruleKeys = (slug: string, scope?: RepertoireEdition) => [
  repertoireBindingKey(slug, scope),
  trackPolicyKey(slug, scope),
];

/** Call it in the transaction that publishes the read-back playlist. A newer list is never replaced. */
export async function publishArtistRepertoires(
  tx: Prisma.TransactionClient,
  input: {
    edition: { id: string; year: number; festivalSlug: string };
    provider: PlaylistProvider;
    choices: Choice[];
    checkedAt: Date;
  },
) {
  const { edition, provider, choices, checkedAt } = input;
  const scope = { festivalSlug: edition.festivalSlug, editionYear: edition.year };
  const allRuleKeys = (slug: string) => [...ruleKeys(slug), ...ruleKeys(slug, scope)];
  const lineup = await tx.lineupEntry.findMany({
    where: { editionId: edition.id },
    select: { artist: { select: { id: true, slug: true, name: true } } },
  });
  const rules = await tx.operationalState.findMany({
    where: { key: { in: lineup.flatMap(({ artist }) => allRuleKeys(artist.slug)) } },
    select: { key: true, payload: true, updatedAt: true },
  });
  const lists = choices.flatMap((choice) => {
    const acts = lineup.filter(({ artist }) => artist.name === choice.artist);
    const songs = songList.safeParse(choice.songs);
    if (acts.length !== 1 || !songs.success) return [];
    const { id, slug } = acts[0].artist;
    // Evidence for one festival edition does not say who the act is on the artist page.
    if (rules.some(({ key }) => ruleKeys(slug, scope).includes(key))) return [];
    // YouTube Music is searched only for the Spotify songs: without them, its list is outdated too.
    const providers = songs.data.length ? [provider] : ["spotify", "youtube_music"];
    return providers.map((name) => ({ artistId: id, provider: name, songs: songs.data }));
  });
  await tx.$executeRaw`
    INSERT INTO "ArtistRepertoire" ("artistId", "provider", "songs", "checkedAt")
    SELECT list."artistId", list."provider", list."songs", ${checkedAt.toISOString()}::timestamp(3)
    FROM jsonb_to_recordset(${JSON.stringify(lists)}::jsonb)
      AS list("artistId" text, "provider" text, "songs" jsonb)
    ORDER BY list."artistId", list."provider"
    ON CONFLICT ("artistId", "provider") DO UPDATE
      SET "songs" = EXCLUDED."songs", "checkedAt" = EXCLUDED."checkedAt"
      WHERE "ArtistRepertoire"."checkedAt" < EXCLUDED."checkedAt"`;
  // A list from before a reviewed rule may show the wrong artist. An excluded act has no list at all.
  await tx.artistRepertoire.deleteMany({
    where: {
      OR: lineup.flatMap(({ artist: { id, slug } }) =>
        rules
          .filter(({ key }) => allRuleKeys(slug).includes(key))
          .map(({ key, payload, updatedAt }) => {
            const excluded = (payload as { excluded?: boolean } | null)?.excluded !== false;
            return key === trackPolicyKey(slug) && excluded
              ? { artistId: id }
              : { artistId: id, checkedAt: { lt: updatedAt } };
          }),
      ),
    },
  });
}

export async function readArtistRepertoire(
  slug: string,
  database?: PrismaClient,
): Promise<ArtistRepertoire> {
  const client = database ?? (await import("../db.ts")).db;
  const rows = await client.artistRepertoire.findMany({ where: { artist: { slug } } });
  return Object.fromEntries(
    rows.flatMap(({ provider, songs, checkedAt }) => {
      const parsed = songList.safeParse(songs);
      return parsed.success
        ? [[provider, { checkedAt: checkedAt.toISOString(), songs: parsed.data }]]
        : [];
    }),
  );
}

/** Adds the songs of playlists that Spotify finished before this list existed. A repeat changes nothing.
 * YouTube plans from that time do not say which video belongs to which artist. */
export async function backfillSpotifyRepertoires(db: PrismaClient) {
  const finished = await db.$queryRaw<
    { jobId: string; id: string; year: number; festivalSlug: string }[]
  >`
    SELECT latest.* FROM (
      SELECT DISTINCT ON (edition.id) job.id AS "jobId", edition.id, edition.year,
        festival.slug AS "festivalSlug", playlist."syncedAt"
      FROM "FestivalPlaylist" playlist
      JOIN "FestivalEdition" edition ON edition.id = playlist."editionId" AND edition."recordState" = 'CURRENT'
      JOIN "Festival" festival ON festival.id = edition."festivalId"
      JOIN "CatalogPlaylistRefresh" job ON job."festivalSlug" = festival.slug AND job."desiredPlan" IS NOT NULL
      JOIN "CatalogPublication" publication ON publication.id = job."publicationId"
        AND publication."editionYear" = edition.year
      LEFT JOIN "OperationalState" state ON state.key = 'playlist-provider:v1:spotify:' || job.id
      WHERE playlist.provider = 'spotify' AND playlist."syncedAt" IS NOT NULL
        AND (job.status = 'SUCCEEDED' OR state.payload->>'status' = 'SUCCEEDED')
      ORDER BY edition.id, publication."createdAt" DESC, job.id DESC
    ) latest ORDER BY latest."syncedAt", latest.id`;
  let playlists = 0;
  for (const { jobId, ...edition } of finished)
    await db.$transaction(async (tx) => {
      const playlist = await tx.festivalPlaylist.findUniqueOrThrow({
        where: { editionId_provider: { editionId: edition.id, provider: "spotify" } },
      });
      const job = await tx.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: jobId } });
      const plan = job.desiredPlan as Record<string, unknown>;
      if (plan.playlist_url !== playlist.url || plan.track_count !== playlist.trackCount) return;
      await publishArtistRepertoires(tx, {
        edition,
        provider: "spotify",
        choices: spotifyChoices(plan),
        checkedAt: playlist.syncedAt!,
      });
      playlists++;
    });
  return playlists;
}

export async function countArtistRepertoires(db: PrismaClient) {
  return db.$queryRaw<{ provider: string; artists: number }[]>`
    SELECT provider, count(*)::int AS artists FROM "ArtistRepertoire"
    WHERE jsonb_path_exists(songs, '$[*] ? (@.trackId != null)')
    GROUP BY provider ORDER BY provider`;
}
