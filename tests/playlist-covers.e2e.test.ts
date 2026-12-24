import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { saveFestivalLogo } from "../lib/catalog/logo-assets.ts";
import { applyDuePlaylistCover } from "../lib/catalog/playlist-covers.ts";
import type { PlaylistProvider } from "../lib/catalog/playlist-provider-scope.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { removePlaylistFixtures } from "./support/playlist-fixtures.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const prefix = "cover-test-";
const year = new Date().getUTCFullYear() + 1;
const stateKey = "playlist-covers:v1:spotify";
const archivesKey = "playlist-provider-archives-v1";
const pauseKey = "playlist-provider-quota:spotify:v1";

type Entry = { status: string; reason?: string; checkedAt: string };
type State = { retryAt?: string; playlists: Record<string, Entry> };
const readState = async () =>
  (await db.operationalState.findUniqueOrThrow({ where: { key: stateKey } }))
    .payload as unknown as State;

async function cleanUp() {
  await removePlaylistFixtures(db, prefix);
  const covers = { startsWith: "playlist-covers:v1:" };
  await db.operationalState.deleteMany({
    where: { OR: [{ key: covers }, { key: { in: [pauseKey, archivesKey] } }] },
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
  if (options.logo) await saveFestivalLogo(db, slug, options.logo, "image/png");
  return { slug, url };
}

/** Records the uploads of one pass and answers each with the given reply. */
async function pass(
  reply: { reason?: string; retryAfterSeconds?: number } | Error = {},
  provider: PlaylistProvider = "spotify",
) {
  const uploads: { url: string; image: string }[] = [];
  const result = await applyDuePlaylistCover(db, provider, async (value) => {
    uploads.push(value);
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return { result, uploads };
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

  for (let run = 0; run < 2; run++) assert.deepEqual(await pass(), { result: null, uploads: [] });

  await saveFestivalLogo(db, slug, await logo("#884422"), "image/png");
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
  });
  const state = await readState();
  assert.equal(state.playlists[missing.url].reason, "logo_missing");
  assert.equal(state.playlists[small.url].reason, "logo_too_small");
  assert.deepEqual(await pass(), { result: null, uploads: [] });
  assert.deepEqual(await readState(), state);

  await saveFestivalLogo(db, missing.slug, await logo("#336699"), "image/png");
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
    assert.deepEqual(await pass({}, provider), { result: null, uploads: [] });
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
  assert.deepEqual(await pass(), { result: null, uploads: [] });
  const state = await readState();
  assert.equal(state.playlists[url].reason, "spotify_scope_missing");
  const wait = Date.parse(state.retryAt!) - Date.parse(state.playlists[url].checkedAt);
  assert.equal(wait, 24 * 60 * 60_000);

  await db.operationalState.update({
    where: { key: stateKey },
    data: { payload: { ...state, retryAt: new Date(Date.now() - 1000).toISOString() } },
  });
  assert.equal((await pass()).uploads[0].url, other.url);
  assert.equal((await pass(new Error("connection lost"))).result?.reason, "cover_failed");
  assert.deepEqual(await pass(), { result: null, uploads: [] });
});

test("an accepted cover that the provider does not show is not sent again", async () => {
  await playlist({ logo: await logo("#336699") });
  const { result } = await pass({ reason: "cover_not_confirmed" });
  assert.equal(result?.status, "KEPT");
  assert.deepEqual(await pass(), { result: null, uploads: [] });
});

test("covers store the wait that Spotify asks for and respect a stored one", async () => {
  await playlist({ logo: await logo("#336699") });
  await pass({ reason: "spotify_paused", retryAfterSeconds: 7200 });
  const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key: pauseKey } });
  assert.ok(Date.parse((payload as { resetAt: string }).resetAt) > Date.now() + 7_000_000);
  await db.operationalState.delete({ where: { key: stateKey } });
  assert.deepEqual(await pass(), { result: null, uploads: [] });
});
