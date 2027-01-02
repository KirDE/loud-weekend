import path from "node:path";
import { Prisma, type PrismaClient } from "@prisma/client";
import { clearPlaylistDiscovery, discoverPlaylistChunk } from "./playlist-discovery.ts";
import { publishYoutubeCheckpoint } from "./youtube-playlist-checkpoint.ts";
import { stagePlaylistPlan, assertSpotifyPlanCurrent } from "./playlist-queue.ts";
import { publishSpotifyCheckpoint } from "./spotify-playlist-checkpoint.ts";
import {
  stageYoutubePlan,
  validateYoutubePlan,
  youtubeProviderState,
  YOUTUBE_URL,
} from "./youtube-playlist-queue.ts";
import { executePlaylistJson } from "./python-playlist-rpc.ts";
import { festivalSpotifyArtists } from "./selection-artists.ts";
import { artistWords } from "./artist-slug.ts";
import {
  runProviderWorker,
  requestedProviders,
  type PlaylistProvider,
} from "./playlist-provider-worker.ts";
import type { PlaylistStage } from "./playlist-failure.ts";

const root = process.cwd();

/**
 * One run of a provider: the next playlist update that is due, or else one cover. `run.stage` names the current step.
 * `execute` starts the Python program with the provider requests.
 */
export async function runPlaylistProvider(
  db: PrismaClient,
  provider: PlaylistProvider,
  run: { stage: PlaylistStage },
  execute = executePlaylistJson,
) {
  const callPython = (op: string, value: unknown, env: NodeJS.ProcessEnv, signal: AbortSignal) =>
    execute(
      process.env.PLAYLIST_PYTHON ?? "python3",
      [path.join(root, "scripts/spotify_gmm_2026/playlist_worker_rpc.py"), op],
      value,
      { cwd: root, env, signal, timeout: 600_000 },
    );
  const result = await runProviderWorker(
    db,
    provider,
    async (claim, guard, signal) => {
      const publication = await db.catalogPublication.findUniqueOrThrow({
        where: { id: claim.publicationId },
      });
      // A worker that continues a stored plan does not need the catalogue, which takes long to load.
      const { databaseOf } = await import("../database.ts");
      const database = databaseOf(db);
      const { readCatalog } = await import("./repository.ts");
      const snapshot = await readCatalog({ database });
      const festival = snapshot.festivals.find(
        (f) => f.slug === claim.festivalSlug && f.editionYear === publication.editionYear,
      );
      if (!festival) throw Error("Current festival required");
      const env = {
        ...process.env,
        FESTIVAL_WORKER_STDIO: "1",
        FESTIVAL_REPORT_ONLY: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        FESTIVALS: festival.slug,
        PLAYLIST_PROVIDER: provider,
        PLAYLIST_LEASE: JSON.stringify(claim),
        PLAYLIST_GUARD_NODE: process.execPath,
        PLAYLIST_GUARD_SCRIPT: path.join(root, "scripts/playlist-lease-guard.ts"),
      };
      const rpc = (op: string, value: unknown, extra: Partial<NodeJS.ProcessEnv> = {}) =>
        callPython(op, value, { ...env, ...extra }, signal);
      let plan = (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } }))
        .desiredPlan as Record<string, any> | null;
      if (provider === "spotify") {
        const url = snapshot.playlists[festival.slug]?.spotifyUrl ?? "";
        if (!plan) {
          run.stage = "spotify_discovery";
          const names = new Set([...festival.headliners, ...festival.lineup]);
          const identities = await festivalSpotifyArtists(database, [...names], {
            festivalSlug: festival.slug,
            editionYear: publication.editionYear,
          });
          plan = (await discoverPlaylistChunk(
            db,
            provider,
            claim,
            {
              season: publication.editionYear,
              festivals: [
                {
                  ...festival,
                  ...identities,
                  artists: [...names],
                  playlistUrl: url,
                },
              ],
            },
            (value) => rpc("discover-spotify", value),
          )) as Record<string, any>;
          plan = (await stagePlaylistPlan(db, claim, plan)) as Record<string, any>;
        }
        await clearPlaylistDiscovery(db, provider, claim);
        await guard();
        await assertSpotifyPlanCurrent(db, claim);
        run.stage = "spotify_apply";
        const report = (await rpc("apply-spotify", plan, { PLAYLIST_EXPECTED_URL: url })) as {
          playlist_url: string;
          artists_count: number;
          track_count: number;
          retryAfterSeconds?: number;
        };
        if (report.retryAfterSeconds)
          throw Object.assign(new Error("Spotify asked for a pause"), {
            code: "SPOTIFY_PAUSED",
            retryAfterSeconds: report.retryAfterSeconds,
          });
        run.stage = "spotify_checkpoint";
        await publishSpotifyCheckpoint(db, claim, {
          url: report.playlist_url,
          artists: report.artists_count,
          tracks: report.track_count,
          expectedUrl: url,
        });
      } else {
        // Discovery uses the frozen song report, never a Spotify API call or write.
        if (!plan) {
          if (requestedProviders(publication.evidence).includes("spotify"))
            throw Error("Own Spotify song report not staged yet");
          const sibling = await db.catalogPlaylistRefresh.findFirst({
            where: {
              festivalSlug: festival.slug,
              desiredPlan: { not: Prisma.DbNull },
              publication: { editionYear: publication.editionYear },
            },
            orderBy: { requestedAt: "desc" },
          });
          plan = sibling?.desiredPlan as Record<string, any> | null;
          if (!plan) throw Error("Spotify song report not staged yet");
          const norm = (n: string) => artistWords(n).replaceAll("-", "");
          const names = new Set((plan.report ?? []).map((r: { artist: string }) => norm(r.artist)));
          const missing = [...festival.headliners, ...festival.lineup].filter(
            (n) => !names.has(norm(n)),
          );
          if (missing.length) {
            // The planner leaves out excluded, tribute and DJ acts. Only its own rule decides which.
            const { spotifyTrackPolicies } = await festivalSpotifyArtists(database, missing, {
              festivalSlug: festival.slug,
              editionYear: publication.editionYear,
            });
            const acts = { ...festival, headliners: [], artists: missing, spotifyTrackPolicies };
            const season = publication.editionYear;
            if (!(await rpc("skips-acts", { season, festivals: [acts] })))
              throw Object.assign(Error("Song report does not cover current lineup"), {
                code: "YOUTUBE_SONG_REPORT_INCOMPLETE",
              });
          }
          // A YouTube-only publication must not stage a Spotify plan: that would
          // falsely supersede the existing Spotify generation across providers.
        }
        const binding = await db.festivalPlaylist.findFirst({
          where: {
            provider: "youtube_music",
            edition: {
              festival: { slug: festival.slug },
              year: publication.editionYear,
              recordState: "CURRENT",
            },
          },
        });
        const url = binding?.url ?? "";
        if (!["", "NEW"].includes(url) && !YOUTUBE_URL.test(url))
          throw Error("Invalid YouTube binding");
        let youtubePlan: unknown = (
          await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id: claim.id } })
        ).youtubePlan;
        if (!youtubePlan) {
          run.stage = "youtube_discovery";
          youtubePlan = await discoverPlaylistChunk(
            db,
            provider,
            claim,
            {
              slug: festival.slug,
              editionYear: publication.editionYear,
              expectedUrl: url,
              sourceReport: plan,
            },
            (value) => rpc("discover-youtube", value),
          );
          youtubePlan = await stageYoutubePlan(db, claim, youtubePlan);
          await clearPlaylistDiscovery(db, provider, claim);
        }
        validateYoutubePlan(youtubePlan);
        if (
          youtubePlan.slug !== festival.slug ||
          youtubePlan.editionYear !== publication.editionYear
        )
          throw Error("Durable YouTube binding mismatch");
        await youtubeProviderState(db, claim, youtubePlan.expectedUrl, "read");
        run.stage = "youtube_apply";
        const result = (await rpc("apply-youtube", youtubePlan, {
          YOUTUBE_EXPECTED_URL: youtubePlan.expectedUrl,
        })) as { url: string; expectedUrl: string; artists: number; tracks: number };
        run.stage = "commit";
        await publishYoutubeCheckpoint(db, claim, result);
      }
    },
    () => run.stage,
  );
  // Playlist updates come first. Only a run without one may send a cover.
  if (result.status !== "IDLE") return result;
  const { applyDuePlaylistCover } = await import("./playlist-covers.ts");
  const cover = await applyDuePlaylistCover(db, provider, async (value) => {
    const env = { ...process.env, FESTIVAL_WORKER_STDIO: "1", PYTHONDONTWRITEBYTECODE: "1" };
    const op = provider === "spotify" ? "cover-spotify" : "cover-youtube";
    return (await callPython(op, value, env, new AbortController().signal)) as object;
  });
  return cover ? { ...result, cover } : result;
}
