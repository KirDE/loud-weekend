/** The songs that the festival playlists use, as one list per artist and provider for the artist page. */
import { z } from "zod";
import type { Database, DatabaseReader } from "../database.ts";
import type { ArtistRepertoire, RepertoireSong } from "../domain/artist.ts";
import { spotifyCoverageCounts, spotifyUnmatchedReason } from "../playlist-coverage.ts";
import { readStates } from "./operational-state.ts";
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
  tx: DatabaseReader,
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
  const { Artist, ArtistRepertoire } = tx.orm.public;
  const lineup = await Artist.where((artist) => artist.appearances.some({ editionId: edition.id }))
    .select("id", "slug", "name")
    .all();
  const rules = await readStates(
    tx,
    lineup.flatMap(({ slug }) => allRuleKeys(slug)),
  );
  const lists = choices.flatMap((choice) => {
    const acts = lineup.filter(({ name }) => name === choice.artist);
    const songs = songList.safeParse(choice.songs);
    if (acts.length !== 1 || !songs.success) return [];
    const { id, slug } = acts[0];
    // Evidence for one festival edition does not say who the act is on the artist page.
    if (rules.some(({ key }) => ruleKeys(slug, scope).includes(key))) return [];
    // YouTube Music is searched only for the Spotify songs: without them, its list is outdated too.
    const providers = songs.data.length ? [provider] : ["spotify", "youtube_music"];
    return providers.map((name) => ({ artistId: id, provider: name, songs: songs.data }));
  });
  const save = tx.raw.sql`
    INSERT INTO "ArtistRepertoire" ("artistId", "provider", "songs", "checkedAt")
    SELECT list."artistId", list."provider", list."songs", ${checkedAt.toISOString()}::timestamp(3)
    FROM jsonb_to_recordset(${JSON.stringify(lists)}::jsonb)
      AS list("artistId" text, "provider" text, "songs" jsonb)
    ORDER BY list."artistId", list."provider"
    ON CONFLICT ("artistId", "provider") DO UPDATE
      SET "songs" = EXCLUDED."songs", "checkedAt" = EXCLUDED."checkedAt"
      WHERE "ArtistRepertoire"."checkedAt" < EXCLUDED."checkedAt"`;
  await tx.execute(save.affectedCount().build());
  // A list from before a reviewed rule may show the wrong artist. An excluded act has no list at all.
  for (const { key, payload, updatedAt } of rules) {
    const { id, slug } = lineup.find((artist) => allRuleKeys(artist.slug).includes(key))!;
    const excluded =
      key === trackPolicyKey(slug) &&
      (payload as { excluded?: boolean } | null)?.excluded !== false;
    const stored = ArtistRepertoire.where({ artistId: id });
    await (excluded
      ? stored.deleteAll()
      : stored.where((list) => list.checkedAt.lt(updatedAt)).deleteAll());
  }
}

export async function readArtistRepertoire(
  slug: string,
  stored?: Database,
): Promise<ArtistRepertoire> {
  const { orm } = stored ?? (await import("../database.ts")).database;
  const rows = await orm.public.ArtistRepertoire.where((list) => list.artist.some({ slug })).all();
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
export async function backfillSpotifyRepertoires(database: Database) {
  const finished = database.raw.sql`
    SELECT latest."jobId", latest.id, latest.year, latest."festivalSlug" FROM (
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
    ) latest ORDER BY latest."syncedAt", latest.id`
    .returnsRow({
      jobId: "pg/text@1",
      id: "pg/text@1",
      year: "pg/int4@1",
      festivalSlug: "pg/text@1",
    })
    .build();
  let playlists = 0;
  for (const { jobId, ...edition } of await database.query(finished))
    await database.transaction(async (tx) => {
      const { CatalogPlaylistRefresh, FestivalPlaylist } = tx.orm.public;
      const binding = { editionId: edition.id, provider: "spotify" };
      const playlist = await FestivalPlaylist.where(binding).firstOrThrow();
      const job = await CatalogPlaylistRefresh.where({ id: jobId }).firstOrThrow();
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

export async function countArtistRepertoires(database: Database) {
  const count = database.raw.sql`
    SELECT provider, count(*)::int AS artists FROM "ArtistRepertoire"
    WHERE jsonb_path_exists(songs, '$[*] ? (@.trackId != null)')
    GROUP BY provider ORDER BY provider`;
  return database.query(count.returnsRow({ provider: "pg/text@1", artists: "pg/int4@1" }).build());
}
