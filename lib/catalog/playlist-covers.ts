import type { Prisma, PrismaClient } from "@prisma/client";
import { renderPlaylistCover } from "../render-playlist-cover.ts";
import type { PlaylistProvider } from "./playlist-provider-scope.ts";
import { isProviderPaused, pauseProvider } from "./provider-pause.ts";

/** Increase this after a visible change of the design: every playlist then gets a new cover. */
const design = 1;
const retryMs = 24 * 60 * 60_000;

/** KEPT waits for another logo, FAILED is tried again. */
type Outcome = { status: "APPLIED" | "KEPT" | "FAILED"; reason?: string };
/** `cover` names the design and the logo that the outcome belongs to. */
type Cover = Outcome & { cover?: string; checkedAt: string };
type CoverState = { retryAt?: string; playlists: Record<string, Cover> };
/** No reason means that the provider confirmed the cover. */
type CoverReply = { reason?: string; retryAfterSeconds?: number };

/**
 * Gives at most one playlist the cover of its festival edition. It never changes a playlist, its link or its tracks.
 * The caller holds the process lock of the provider, so no other run writes this state.
 */
export async function applyDuePlaylistCover(
  db: PrismaClient,
  provider: PlaylistProvider,
  upload: (value: { url: string; image: string }) => Promise<CoverReply>,
) {
  if (await isProviderPaused(db, provider)) return null;
  const now = new Date();
  const checkedAt = now.toISOString();
  const read = async (key: string) =>
    (await db.operationalState.findUnique({ where: { key } }))?.payload;
  const key = `playlist-covers:v1:${provider}`;
  const stored = (await read(key)) as CoverState | undefined;
  const archives = (await read("playlist-provider-archives-v1")) as Record<string, string[]>;
  const bindings = await db.festivalPlaylist.findMany({
    where: {
      provider,
      // Set by the worker only, after it has read the playlist back from its own account.
      syncedAt: { not: null },
      edition: { recordState: "CURRENT", year: { gte: now.getUTCFullYear() } },
    },
    select: {
      url: true,
      edition: {
        select: {
          year: true,
          festival: { select: { slug: true, logo: { select: { assetHash: true } } } },
        },
      },
    },
  });

  const state: CoverState = { playlists: {} };
  const due = [];
  for (const { url, edition } of bindings) {
    if (archives?.[provider]?.includes(url.split(/[/=]/).at(-1)!)) continue;
    const sha256 = edition.festival.logo?.assetHash;
    const cover = sha256 && `${design}:${sha256}`;
    const last = stored?.playlists[url];
    if (last) state.playlists[url] = last;
    if (!sha256) {
      if (last?.reason !== "logo_missing")
        state.playlists[url] = { status: "KEPT", reason: "logo_missing", checkedAt };
    } else if (last?.cover !== cover || last?.status === "FAILED")
      due.push({ url, sha256, cover, edition, last: last?.checkedAt ?? "" });
  }

  const waiting = stored?.retryAt && new Date(stored.retryAt) > now;
  if (waiting) state.retryAt = stored.retryAt;
  // The playlist that waited longest comes first, so a refused one cannot hold back the others.
  const [next] = waiting ? [] : due.sort((a, b) => a.last.localeCompare(b.last));
  let result: (Outcome & { festivalSlug: string }) | null = null;
  if (next) {
    const { url, sha256, cover, edition } = next;
    let outcome: Outcome = { status: "FAILED", reason: "cover_failed" };
    try {
      const { bytes } = await db.assetBlob.findUniqueOrThrow({ where: { sha256 } });
      const image = await renderPlaylistCover(Buffer.from(bytes), edition.year);
      if (!image) outcome = { status: "KEPT", reason: "logo_too_small" };
      else {
        const { reason, retryAfterSeconds } = await upload({
          url,
          image: image.toString("base64"),
        });
        if (retryAfterSeconds) await pauseProvider(db, provider, retryAfterSeconds * 1000);
        // An accepted image that the provider does not show yet is never sent again.
        const status = reason === "cover_not_confirmed" ? "KEPT" : "FAILED";
        outcome = reason ? { status, reason } : { status: "APPLIED" };
      }
    } catch {
      // A cover never makes the run of the playlist worker fail. The stored reason reports it.
    }
    state.playlists[url] = { ...outcome, cover, checkedAt };
    if (outcome.status === "FAILED")
      state.retryAt = new Date(now.getTime() + retryMs).toISOString();
    result = { festivalSlug: edition.festival.slug, ...outcome };
  }
  const payload = state as unknown as Prisma.InputJsonValue;
  await db.operationalState.upsert({
    where: { key },
    create: { key, payload },
    update: { payload },
  });
  return result;
}
