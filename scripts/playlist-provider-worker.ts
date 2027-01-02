import { closeDatabase, database } from "../lib/database.ts";
import { playlistFailure, type PlaylistStage } from "../lib/catalog/playlist-failure.ts";
import { acquireProviderProcessLock } from "../lib/catalog/playlist-process-lock.ts";
import { runPlaylistProvider } from "../lib/catalog/playlist-provider-run.ts";
import type { PlaylistProvider } from "../lib/catalog/playlist-provider-worker.ts";

const provider = process.argv[2] as PlaylistProvider;
const run: { stage: PlaylistStage } = { stage: "setup" };
let release: Awaited<ReturnType<typeof acquireProviderProcessLock>> = null;
try {
  if (!["spotify", "youtube_music"].includes(provider))
    throw Error("Explicit playlist provider required");
  release = await acquireProviderProcessLock(provider);
  // A deployment holds the lock until the new release runs. The timer starts this worker again.
  const result = release
    ? await runPlaylistProvider(database, provider, run)
    : { status: "DEFERRED", provider, reason: "provider lock taken" };
  console.log(JSON.stringify(result));
  // Failed provider state is durable; the other provider has its own unit/timer.
  if (result.status === "FAILED") process.exitCode = 1;
} catch (error) {
  console.error(playlistFailure(run.stage, error));
  process.exitCode = 1;
} finally {
  await release?.();
  await closeDatabase();
}
