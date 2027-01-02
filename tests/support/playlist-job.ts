import type { PrismaClient } from "@prisma/client";
import { databaseOf } from "../../lib/database.ts";
import type { PlaylistStage } from "../../lib/catalog/playlist-failure.ts";
import { runPlaylistProvider } from "../../lib/catalog/playlist-provider-run.ts";
import type { PlaylistProvider } from "../../lib/catalog/playlist-provider-worker.ts";
import { executePlaylistJson } from "../../lib/catalog/python-playlist-rpc.ts";

/**
 * Runs the playlist job of a provider in this process. `program` is the Python program that takes the place of the
 * provider. It gets the path and the arguments of the real script.
 */
export function runPlaylistJob(db: PrismaClient, provider: PlaylistProvider, program: string) {
  const run: { stage: PlaylistStage } = { stage: "setup" };
  return runPlaylistProvider(databaseOf(db), provider, run, (executable, args, value, options) =>
    executePlaylistJson(executable, [program, ...args], value, options),
  );
}
