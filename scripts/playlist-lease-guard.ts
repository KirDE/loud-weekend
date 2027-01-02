import { createInterface } from "node:readline";
import { db } from "../lib/db.ts";
import {
  renewPlaylistRefreshLease,
  spotifyCreationState,
  assertSpotifyPlanCurrent,
} from "../lib/catalog/playlist-queue.ts";
import {
  readYoutubeCheckpoint,
  youtubeProviderState,
  saveYoutubeProgress,
} from "../lib/catalog/youtube-playlist-queue.ts";

async function guardSpotify(action: string, payload?: string) {
  const claim = JSON.parse(process.env.PLAYLIST_LEASE ?? "null");
  claim.leaseExpiresAt = new Date(claim.leaseExpiresAt);
  const renewed = await renewPlaylistRefreshLease(db, claim, 120_000);
  await assertSpotifyPlanCurrent(db, claim);
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: claim.publicationId },
    select: { createdAt: true, editionYear: true },
  });
  const expectedUrl = process.env.PLAYLIST_EXPECTED_URL ?? "";
  const creating = ["", "NEW"].includes(expectedUrl);
  let state;
  if (creating) {
    // Includes edition, binding and newer-publication checks inside the fence.
    state = await spotifyCreationState(
      db,
      claim,
      action as "read" | "reserve" | "bind" | "create-rejected",
      expectedUrl,
      payload === undefined ? undefined : JSON.parse(payload),
    );
  } else {
    if (action !== "read") throw new Error("Existing playlist cannot create");
    const binding = await db.festivalPlaylist.findFirst({
      where: {
        provider: "spotify",
        url: expectedUrl,
        edition: {
          year: publication.editionYear,
          recordState: "CURRENT",
          festival: { slug: claim.festivalSlug },
        },
      },
    });
    if (!binding) throw new Error("Playlist binding changed");
  }
  const [stamp] = await db.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  if (renewed.leaseExpiresAt.getTime() - stamp.now.getTime() < 60_000)
    throw new Error("Insufficient request lifetime");
  return state;
}

async function guardYoutube(action: string, json?: string) {
  const claim = JSON.parse(process.env.PLAYLIST_LEASE ?? "null");
  claim.leaseExpiresAt = new Date(claim.leaseExpiresAt);
  const renewed = await renewPlaylistRefreshLease(db, claim, 120_000);
  const [stamp] = await db.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  if (renewed.leaseExpiresAt.getTime() - stamp.now.getTime() < 60_000)
    throw new Error("Insufficient request lifetime");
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
      db,
      claim,
      expectedUrl,
      payload as Parameters<typeof saveYoutubeProgress>[3],
    );
  return youtubeProviderState(
    db,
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
