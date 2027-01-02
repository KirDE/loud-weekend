import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { saveFestivalLogo } from "../lib/catalog/logo-assets.ts";
import { applyDuePlaylistCover } from "../lib/catalog/playlist-covers.ts";
import type { PlaylistProvider } from "../lib/catalog/playlist-provider-scope.ts";
import { runProviderWorker } from "../lib/catalog/playlist-provider-worker.ts";
import { isProviderPaused } from "../lib/catalog/provider-pause.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { removePlaylistFixtures } from "./support/playlist-fixtures.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const prefix = "cover-test-";
const year = new Date().getUTCFullYear() + 1;
const stateKey = "playlist-covers:v1:spotify";
const archivesKey = "playlist-provider-archives-v1";
const pauseKeys = ["spotify", "youtube_music"].map((name) => `playlist-provider-quota:${name}:v1`);

type Entry = { status: string; reason?: string; checkedAt: string; sendingUntil?: string };
type State = { retryAt?: string; playlists: Record<string, Entry> };
const readState = async () =>
  (await db.operationalState.findUniqueOrThrow({ where: { key: stateKey } }))
    .payload as unknown as State;

async function cleanUp() {
  await removePlaylistFixtures(db, prefix);
  const covers = { startsWith: "playlist-covers:v1:" };
  await db.operationalState.deleteMany({
    where: { OR: [{ key: covers }, { key: { in: [...pauseKeys, archivesKey] } }] },
  });
}
test.beforeEach(cleanUp);
test.after(async () => {
  await cleanUp();
  await db.$disconnect();
});

const logo = (color: string, size = 60) =>
  sharp({ create: { width: size, height: size, channels: 3, background: color } })
    .png()
    .toBuffer();

/** A festival with one playlist that the worker has already read back. */
async function playlist(
  options: {
    logo?: Buffer;
    provider?: PlaylistProvider;
    edition?: { recordState?: "ARCHIVED"; year?: number };
    syncedAt?: null;
  } = {},
) {
  const { provider = "spotify" } = options;
  const id = randomUUID();
  const slug = prefix + id;
  const url =
    provider === "spotify"
      ? "https://open.spotify.com/playlist/" + id.replaceAll("-", "").slice(0, 22)
      : "https://music.youtube.com/playlist?list=PL" + id;
  await db.festival.create({
    data: {
      slug,
      name: "Synthetic",
      country: "Test",
      countryCode: "DE",
      genres: [],
      officialUrl: "https://example.test/",
      editions: {
        create: {
          year,
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
          ...options.edition,
          playlists: {
            create: {
              provider,
              url,
              artistCount: 1,
              trackCount: 2,
              syncedAt: options.syncedAt === null ? null : new Date("2026-01-01"),
            },
          },
        },
      },
    },
  });
  if (options.logo) await saveFestivalLogo(databaseOf(db), slug, options.logo, "image/png");
  return { slug, url };
}

type Reply = { reason?: string; unclear?: boolean; retryAfterSeconds?: number };

/** Records the uploads of one pass and answers each with the given reply. A read shows the given images. */
async function pass(
  reply: Reply | Error = {},
  provider: PlaylistProvider = "spotify",
  images: string[] | Error = ["mosaic"],
) {
  const uploads: { url: string; image: string; before?: string[] }[] = [];
  let reads = 0;
  const result = await applyDuePlaylistCover(
    databaseOf(db),
    provider,
    async ({ url, image, before }) => {
      const answer = image ? reply : images;
      if (image) uploads.push({ url, image, before });
      else reads++;
      if (answer instanceof Error) throw answer;
      return Array.isArray(answer) ? { images: answer } : answer;
    },
  );
  return { result, uploads, reads };
}
const nothing = { result: null, uploads: [], reads: 0 };

/** Lets the stored wait of the covers end. */
async function endWait(key = stateKey) {
  const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key } });
  const retryAt = new Date(Date.now() - 1000).toISOString();
  await db.operationalState.update({
    where: { key },
    data: { payload: { ...(payload as object), retryAt } },
  });
}

test("a playlist gets one cover, and only another logo replaces it", async () => {
  const { slug, url } = await playlist({ logo: await logo("#336699") });
  const before = await db.festivalPlaylist.findMany({ where: { url } });
  const first = await pass();
  assert.deepEqual(first.result, { festivalSlug: slug, status: "APPLIED" });
  assert.deepEqual(
    first.uploads.map((upload) => upload.url),
    [url],
  );
  const image = sharp(Buffer.from(first.uploads[0].image, "base64"));
  const { format, width, height } = await image.metadata();
  assert.deepEqual({ format, width, height }, { format: "jpeg", width: 640, height: 640 });

  for (let run = 0; run < 2; run++) assert.deepEqual(await pass(), nothing);

  await saveFestivalLogo(databaseOf(db), slug, await logo("#884422"), "image/png");
  const next = await pass();
  assert.equal(next.uploads.length, 1);
  assert.notEqual(next.uploads[0].image, first.uploads[0].image);
  assert.deepEqual(await db.festivalPlaylist.findMany({ where: { url } }), before);
});

test("playlists without a usable logo keep their artwork and name the reason", async () => {
  const missing = await playlist();
  const small = await playlist({ logo: await logo("#336699", 16) });
  assert.deepEqual(await pass(), {
    result: { festivalSlug: small.slug, status: "KEPT", reason: "logo_too_small" },
    uploads: [],
    reads: 0,
  });
  const state = await readState();
  assert.equal(state.playlists[missing.url].reason, "logo_missing");
  assert.equal(state.playlists[small.url].reason, "logo_too_small");
  assert.deepEqual(await pass(), nothing);
  assert.deepEqual(await readState(), state);

  await saveFestivalLogo(databaseOf(db), missing.slug, await logo("#336699"), "image/png");
  assert.equal((await pass()).result?.festivalSlug, missing.slug);
});

test("archived, past, unsynced and protected playlists are never touched", async () => {
  const image = await logo("#336699");
  await playlist({ logo: image, edition: { recordState: "ARCHIVED" } });
  await playlist({ logo: image, edition: { year: year - 2 } });
  await playlist({ logo: image, syncedAt: null });
  const { url } = await playlist({ logo: image, provider: "youtube_music" });
  const protect = (ids: string[]) =>
    db.operationalState.upsert({
      where: { key: archivesKey },
      create: { key: archivesKey, payload: { youtube_music: ids } },
      update: { payload: { youtube_music: ids } },
    });
  await protect([url.split("=")[1]]);
  for (const provider of ["spotify", "youtube_music"] as const)
    assert.deepEqual(await pass({}, provider), nothing);
  await protect([]);
  assert.equal((await pass({}, "youtube_music")).uploads[0].url, url);
});

test("a refused cover waits for a day and does not hold back the next playlist", async () => {
  const image = await logo("#336699");
  const { slug, url } = await playlist({ logo: image });
  assert.deepEqual((await pass({ reason: "spotify_scope_missing" })).result, {
    festivalSlug: slug,
    status: "FAILED",
    reason: "spotify_scope_missing",
  });
  const other = await playlist({ logo: image });
  assert.deepEqual(await pass(), nothing);
  const state = await readState();
  assert.equal(state.playlists[url].reason, "spotify_scope_missing");
  const wait = Date.parse(state.retryAt!) - Date.parse(state.playlists[url].checkedAt);
  assert.equal(wait, 24 * 60 * 60_000);

  await endWait();
  assert.equal((await pass()).uploads[0].url, other.url);
  const unread = await pass({}, "spotify", new Error("connection lost"));
  assert.deepEqual(unread.uploads, []);
  assert.deepEqual(unread.result, { festivalSlug: slug, status: "FAILED", reason: "cover_failed" });
  assert.deepEqual(await pass(), nothing);
});

test("after an unclear upload the playlist is only read until the result is known", async () => {
  const { url } = await playlist({ logo: await logo("#336699") });
  for (const answer of [
    new Error("worker stopped"),
    { reason: "spotify_rejected_503", unclear: true },
    { reason: "spotify_paused", unclear: true, retryAfterSeconds: 1 },
  ]) {
    await db.operationalState.deleteMany({ where: { key: { in: [stateKey, ...pauseKeys] } } });
    const sent = await pass(answer);
    assert.deepEqual(sent.uploads[0].before, ["mosaic"]);
    assert.equal(sent.result?.status, "SENT");
    assert.deepEqual(await pass(), nothing);
    await db.operationalState.deleteMany({ where: { key: { in: pauseKeys } } });

    await endWait();
    const unread = await pass({}, "spotify", new Error("connection lost"));
    assert.deepEqual([unread.result?.status, unread.uploads, unread.reads], ["SENT", [], 1]);
    await endWait();
    const shown = await pass({}, "spotify", ["cover"]);
    assert.deepEqual([shown.result?.status, shown.uploads, shown.reads], ["APPLIED", [], 1]);
    assert.deepEqual(await pass(), nothing);
  }
  assert.equal("before" in (await readState()).playlists[url], false);
});

test("a playlist that belongs to another edition by now keeps its artwork", async () => {
  const { url } = await playlist({ logo: await logo("#336699"), provider: "youtube_music" });
  const requests: object[] = [];
  const run = () =>
    applyDuePlaylistCover(databaseOf(db), "youtube_music", async (value) => {
      requests.push(value);
      return { reason: "youtube_playlist_edition_mismatch", unclear: false };
    });
  const result = await run();
  assert.equal(result?.status, "KEPT");
  assert.equal(result.reason, "youtube_playlist_edition_mismatch");
  assert.equal(await run(), null);
  assert.deepEqual(requests, [{ url, edition: { festival: "Synthetic", year } }]);
});

test("the upload is stored before it is sent", async () => {
  const { url } = await playlist({ logo: await logo("#336699") });
  let stored: State | undefined;
  await applyDuePlaylistCover(databaseOf(db), "spotify", async ({ image }) => {
    if (!image) return { images: ["mosaic"] };
    stored = await readState();
    return {};
  });
  assert.equal(stored?.playlists[url].status, "SENT");
  assert.ok(Date.parse(stored.playlists[url].sendingUntil!) > Date.now() + 600_000);
  assert.equal((await readState()).playlists[url].sendingUntil, undefined);
});

test("an edition that closes before the upload keeps its playlist as it is", async () => {
  const { slug, url } = await playlist({ logo: await logo("#336699") });
  const calls: boolean[] = [];
  const result = await applyDuePlaylistCover(databaseOf(db), "spotify", async ({ image }) => {
    calls.push(image !== undefined);
    await db.festivalEdition.updateMany({
      where: { festival: { slug } },
      data: { recordState: "ARCHIVED" },
    });
    return { images: ["mosaic"] };
  });
  assert.deepEqual([calls, result?.status], [[false], "FAILED"]);
  assert.equal("sendingUntil" in (await readState()).playlists[url], false);
});

test("a cover is sent again only after a read shows that the upload got lost", async () => {
  const unclear = { reason: "cover_failed", unclear: true };
  await playlist({ logo: await logo("#336699") });
  await pass(unclear);
  await endWait();
  const lost = await pass();
  assert.deepEqual([lost.result?.reason, lost.uploads], ["cover_missing", []]);
  await endWait();
  assert.equal((await pass()).uploads.length, 1);

  // YouTube keeps the ID of a replaced image, so only a missing image proves that the upload got lost.
  const youtube = async (before: string[], reason: string) => {
    await cleanUp();
    await playlist({ logo: await logo("#336699"), provider: "youtube_music" });
    await pass(unclear, "youtube_music", before);
    await endWait("playlist-covers:v1:youtube_music");
    assert.equal((await pass({}, "youtube_music", before)).result?.reason, reason);
  };
  await youtube([], "cover_missing");
  await youtube(["hero"], "cover_not_confirmed");
});

test("an exhausted YouTube quota also stops the playlist jobs", async () => {
  const { url } = await playlist({ logo: await logo("#336699"), provider: "youtube_music" });
  const refusal = { reason: "youtube_rejected_403_quotaExceeded" };
  const { result, uploads } = await pass(refusal, "youtube_music", []);
  assert.deepEqual([result?.status, uploads[0].url], ["FAILED", url]);
  assert.equal(await isProviderPaused(databaseOf(db), "youtube_music"), true);
  assert.equal(await isProviderPaused(databaseOf(db), "spotify"), false);
  const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key: pauseKeys[1] } });
  const reset = new Date((payload as { resetAt: string }).resetAt);
  assert.equal(reset.toLocaleTimeString("en-GB", { timeZone: "America/Los_Angeles" }), "00:00:00");
  const job = await runProviderWorker(databaseOf(db), "youtube_music", async () => {
    throw Error("No job may start");
  });
  assert.equal(job.status, "IDLE");
});

test("an accepted cover that the provider does not show is not sent again", async () => {
  await playlist({ logo: await logo("#336699") });
  const { result } = await pass({ reason: "cover_not_confirmed" });
  assert.equal(result?.status, "KEPT");
  assert.deepEqual(await pass(), nothing);
});

test("covers store the wait that Spotify asks for and respect a stored one", async () => {
  await playlist({ logo: await logo("#336699") });
  await pass({ reason: "spotify_paused", retryAfterSeconds: 7200 });
  const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key: pauseKeys[0] } });
  assert.ok(Date.parse((payload as { resetAt: string }).resetAt) > Date.now() + 7_000_000);
  await db.operationalState.delete({ where: { key: stateKey } });
  assert.deepEqual(await pass(), nothing);
});
