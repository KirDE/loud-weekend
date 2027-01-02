import { database } from "../lib/database.ts";
import { db } from "../lib/db.ts";
import { playlistFailure, type PlaylistStage } from "../lib/catalog/playlist-failure.ts";
import { acquireProviderProcessLock } from "../lib/catalog/playlist-process-lock.ts";
import { runPlaylistProvider } from "../lib/catalog/playlist-provider-run.ts";
import type { PlaylistProvider } from "../lib/catalog/playlist-provider-worker.ts";

const provider = process.argv[2] as PlaylistProvider;
const run: { stage: PlaylistStage } = { stage: "setup" };
let release: (() => Promise<void>) | undefined;
try {
  if (!["spotify", "youtube_music"].includes(provider))
    throw Error("Explicit playlist provider required");
  release = await acquireProviderProcessLock(provider);
  const result = await runPlaylistProvider(database, provider, run);
  console.log(JSON.stringify(result));
  // Failed provider state is durable; the other provider has its own unit/timer.
  if (result.status === "FAILED") process.exitCode = 1;
} catch (error) {
  console.error(playlistFailure(run.stage, error));
  process.exitCode = 1;
} finally {
  await release?.();
  await db.$disconnect();
}
