import { and } from "@prisma/orm-postgres/orm-client";
import type { Database, DatabaseReader } from "../database.ts";
import { renderPlaylistCover } from "../render-playlist-cover.ts";
import type { PlaylistProvider } from "./playlist-provider-scope.ts";
import { lockFestivalPlaylists } from "./playlist-queue.ts";
import { isProviderPaused, pauseProvider, pauseUntilQuotaReset } from "./provider-pause.ts";

/** Increase this after a visible change of the design: every playlist then gets a new cover. */
const design = 1;
const retryMs = 24 * 60 * 60_000;
const checkMs = 60 * 60_000;
/** Longer than the worker lets one upload run. */
const sendingMs = 11 * 60_000;

/** KEPT waits for another logo, FAILED is tried again. SENT has no clear answer yet and is only read. */
type Outcome = { status: "APPLIED" | "KEPT" | "FAILED" | "SENT"; reason?: string };
/** `cover` names the design and the logo that the outcome belongs to, `before` the images shown before the upload. */
type Cover = Outcome & {
  cover?: string;
  before?: string[];
  checkedAt: string;
  /** Until then `openNextEdition` does not archive the edition, because the image is on its way. */
  sendingUntil?: string;
};
type CoverState = { retryAt?: string; playlists: Record<string, Cover> };
/** Without an image the playlist is only read. The read before an upload names the edition that it must belong to. */
type CoverRequest = {
  url: string;
  image?: string;
  before?: string[];
  edition?: { festival: string; year: number };
};
/**
 * A read returns `images`. An upload without a reason is confirmed. `unclear` means that the provider may have accepted
 * the image.
 */
type CoverReply = {
  images?: string[];
  reason?: string;
  unclear?: boolean;
  retryAfterSeconds?: number;
};

/** Decides from a later read what became of an upload without a clear answer. */
function settle(provider: PlaylistProvider, before: string[], images: string[]): Outcome {
  if (images.length && images.join() !== before.join()) return { status: "APPLIED" };
  // YouTube keeps the ID of a replaced image, so the same ID proves nothing.
  if (images.length && provider === "youtube_music")
    return { status: "KEPT", reason: "cover_not_confirmed" };
  return { status: "FAILED", reason: "cover_missing" };
}

/**
 * Gives at most one playlist the cover of its festival edition. It never changes a playlist, its link or its tracks.
 * The caller holds the process lock of the provider, so no other run writes this state.
 */
export async function applyDuePlaylistCover(
  database: Database,
  provider: PlaylistProvider,
  send: (value: CoverRequest) => Promise<CoverReply>,
) {
  const { AssetBlob, FestivalPlaylist, OperationalState } = database.orm.public;
  if (await isProviderPaused(database, provider)) return null;
  const now = new Date();
  const checkedAt = now.toISOString();
  const read = async (key: string) => (await OperationalState.where({ key }).first())?.payload;
  const key = `playlist-covers:v1:${provider}`;
  const stored = (await read(key)) as CoverState | undefined;
  const archives = (await read("playlist-provider-archives-v1")) as Record<string, string[]>;
  // Set by the worker only, after it has read the playlist back from its own account.
  const bindings = await FestivalPlaylist.where({ provider })
    .where((playlist) => playlist.syncedAt.isNotNull())
    .where((playlist) =>
      playlist.edition.some((edition) =>
        and(edition.recordState.eq("CURRENT"), edition.year.gte(now.getUTCFullYear())),
      ),
    )
    .select("url")
    .include("edition", (edition) =>
      edition.select("year").include("festival", (festival) => festival.include("logo")),
    )
    .all();

  const state: CoverState = { playlists: {} };
  const due = [];
  for (const { url, edition } of bindings) {
    const { year } = edition!;
    const { logo, ...festival } = edition!.festival!;
    if (archives?.[provider]?.includes(url.split(/[/=]/).at(-1)!)) continue;
    const sha256 = logo?.assetHash;
    const cover = sha256 && `${design}:${sha256}`;
    const last = stored?.playlists[url];
    if (last) state.playlists[url] = last;
    if (!sha256) {
      if (last?.reason !== "logo_missing")
        state.playlists[url] = { status: "KEPT", reason: "logo_missing", checkedAt };
    } else if (last?.cover !== cover || last?.status === "FAILED" || last?.status === "SENT")
      due.push({ url, sha256, cover, festival, year, last });
  }

  const waiting = stored?.retryAt && new Date(stored.retryAt) > now;
  if (waiting) state.retryAt = stored.retryAt;
  // The playlist that waited longest comes first, so a refused one cannot hold back the others.
  const [next] = waiting
    ? []
    : due.sort((a, b) => (a.last?.checkedAt ?? "").localeCompare(b.last?.checkedAt ?? ""));
  const save = async (reader: DatabaseReader) => {
    await reader.orm.public.OperationalState.upsert({
      create: { key, payload: state },
      update: { payload: state },
      conflictOn: ["key"],
    });
  };
  const request = async (value: CoverRequest) => {
    const reply = await send(value);
    if (reply.retryAfterSeconds)
      await pauseProvider(database, provider, reply.retryAfterSeconds * 1000);
    if (reply.reason === "youtube_rejected_403_quotaExceeded") await pauseUntilQuotaReset(database);
    return reply;
  };
  let result: (Outcome & { festivalSlug: string }) | null = null;
  if (next) {
    const { url, sha256, cover, festival, year, last } = next;
    let outcome: Outcome = { status: "FAILED", reason: "cover_failed" };
    let before: string[] | undefined;
    const record = () => {
      state.playlists[url] = { ...outcome, cover, ...(before && { before }), checkedAt };
      const wait = { FAILED: retryMs, SENT: checkMs, APPLIED: 0, KEPT: 0 }[outcome.status];
      if (wait) state.retryAt = new Date(now.getTime() + wait).toISOString();
      else delete state.retryAt;
    };
    try {
      if (last?.status === "SENT" && last.cover === cover) {
        before = last.before ?? [];
        outcome = { status: "SENT", reason: "cover_unclear" };
        const { images, reason } = await request({ url });
        if (images) outcome = settle(provider, before, images);
        else if (reason) outcome.reason = reason;
      } else {
        const { bytes } = await AssetBlob.where({ sha256 }).select("bytes").firstOrThrow();
        const image = await renderPlaylistCover(Buffer.from(bytes), year);
        const shown = image && (await request({ url, edition: { festival: festival.name, year } }));
        if (!shown) outcome = { status: "KEPT", reason: "logo_too_small" };
        else if (shown.reason === "youtube_playlist_edition_mismatch")
          outcome = { status: "KEPT", reason: shown.reason };
        else if (!shown.images) outcome.reason = shown.reason ?? "cover_failed";
        else {
          const images = shown.images;
          await database.transaction(async (tx) => {
            // A playlist job and the change to the next edition take this lock as well.
            await lockFestivalPlaylists(tx, festival.slug);
            const current = await tx.orm.public.FestivalPlaylist.where({ provider, url })
              .where((playlist) => playlist.edition.some({ recordState: "CURRENT" }))
              .first();
            if (!current) throw Error("Edition was archived");
            // Stored before the upload: if its answer is lost, the next run reads and does not send again.
            before = images;
            outcome = { status: "SENT", reason: "cover_unclear" };
            record();
            state.playlists[url].sendingUntil = new Date(Date.now() + sendingMs).toISOString();
            await save(tx);
          });
          const reply = await request({ url, image: image.toString("base64"), before });
          const { reason, unclear } = reply;
          if (unclear) outcome.reason = reason;
          else if (!reason) outcome = { status: "APPLIED" };
          // An accepted image that the provider does not show yet is never sent again.
          else outcome = { status: reason === "cover_not_confirmed" ? "KEPT" : "FAILED", reason };
        }
      }
    } catch {
      // A cover never makes the run of the playlist worker fail. The stored reason reports it.
    }
    if (outcome.status !== "SENT") before = undefined;
    record();
    result = { festivalSlug: festival.slug, ...outcome };
  }
  await save(database);
  return result;
}
