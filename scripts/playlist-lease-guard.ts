import { createInterface } from "node:readline";
import { database } from "../lib/database.ts";
import { db } from "../lib/db.ts";
import {
  databaseTime,
  playlistBinding,
  renewPlaylistRefreshLease,
  spotifyCreationState,
  assertSpotifyPlanCurrent,
  type PlaylistLease,
} from "../lib/catalog/playlist-queue.ts";
import {
  readYoutubeCheckpoint,
  youtubeProviderState,
  saveYoutubeProgress,
} from "../lib/catalog/youtube-playlist-queue.ts";

/** Renews the lease of the job. `requireTime` checks that it lasts longer than one provider request. */
async function renewedLease() {
  const stored = JSON.parse(process.env.PLAYLIST_LEASE ?? "null");
  const claim: PlaylistLease = { ...stored, leaseExpiresAt: new Date(stored.leaseExpiresAt) };
  const { leaseExpiresAt } = await renewPlaylistRefreshLease(database, claim, 120_000);
  const requireTime = async () => {
    const now = await databaseTime(database);
    if (leaseExpiresAt.getTime() - now.getTime() < 60_000)
      throw new Error("Insufficient request lifetime");
  };
  return { claim, requireTime };
}

async function guardSpotify(action: string, payload?: string) {
  const { claim, requireTime } = await renewedLease();
  await assertSpotifyPlanCurrent(database, claim);
  const expectedUrl = process.env.PLAYLIST_EXPECTED_URL ?? "";
  const creating = ["", "NEW"].includes(expectedUrl);
  let state;
  if (creating) {
    // Includes edition, binding and newer-publication checks inside the fence.
    state = await spotifyCreationState(
      database,
      claim,
      action as "read" | "reserve" | "bind" | "create-rejected",
      expectedUrl,
      payload === undefined ? undefined : JSON.parse(payload),
    );
  } else {
    if (action !== "read") throw new Error("Existing playlist cannot create");
    const { editionYear } = await database.orm.public.CatalogPublication.where({
      id: claim.publicationId,
    })
      .select("editionYear")
      .firstOrThrow();
    const { playlist } = await playlistBinding(
      database,
      claim.festivalSlug,
      editionYear,
      "spotify",
    );
    if (playlist?.url !== expectedUrl) throw new Error("Playlist binding changed");
  }
  await requireTime();
  return state;
}

async function guardYoutube(action: string, json?: string) {
  const { claim, requireTime } = await renewedLease();
  await requireTime();
  const expectedUrl = process.env.YOUTUBE_EXPECTED_URL ?? "";
  let payload: unknown;
  if (
    [
      "reserve",
      "adopt",
      "bind",
      "insert",
      "confirm",
      "metadata",
      "metadata-confirm",
      "progress",
      "create-rejected",
      "insert-rejected",
      "metadata-rejected",
    ].includes(action)
  ) {
    payload = readYoutubeCheckpoint(action, json ?? "");
  }
  if (action === "progress")
    return saveYoutubeProgress(
      database,
      claim,
      expectedUrl,
      payload as Parameters<typeof saveYoutubeProgress>[3],
    );
  return youtubeProviderState(
    database,
    claim,
    expectedUrl,
    action as Parameters<typeof youtubeProviderState>[3],
    payload,
  );
}

const guards = { youtube_music: guardYoutube, spotify: guardSpotify };
try {
  const guard = guards[process.env.PLAYLIST_PROVIDER as keyof typeof guards];
  if (!guard) throw new Error("Explicit playlist provider required");
  // One question per line: the action and, after a space, its payload as JSON. Any refusal ends the process.
  for await (const line of createInterface({ input: process.stdin })) {
    const [, action, payload] = line.match(/^([a-z-]+)(?: (.+))?$/)!;
    console.log(JSON.stringify((await guard(action, payload)) ?? {}));
  }
} catch {
  process.exitCode = 1;
} finally {
  process.stdin.destroy();
  await db.$disconnect();
}
