import { databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { GET } from "../app/api/artist-pictures/[filename]/route.ts";
import { readArtistMedia } from "../lib/catalog/artist-media.ts";
import { type MediaSources, runArtistMedia } from "../lib/catalog/artist-media-job.ts";
import { withholdArtistMedia } from "../lib/catalog/artist-media-publication.ts";
import { joinArtists } from "../lib/catalog/join-artists.ts";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import { scalePicture } from "../lib/catalog/wikimedia-requests.ts";
import { db } from "./support/db.ts";
import { musicBrainzAnswer, spotifyIdOf, wikidataAnswer } from "./support/artist-link-answers.ts";
import {
  articleAnswer,
  commonsAnswer,
  introductionAnswer,
} from "./support/artist-media-answers.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const key = "artist-enrichment";
const prefix = `media-${randomUUID().slice(0, 8)}`;
const start = Date.UTC(2027, 0, 1);
type Source = {
  item: string;
  /** Name and content of the Commons file. */
  picture?: string;
  license?: string;
  replaced?: string;
  articles: Record<string, string>;
  modified?: string;
};
const sources = new Map<string, Source>();
const downloads: string[] = [];

test.before(async () => {
  assert.equal(await db.operationalState.count({ where: { key } }), 0, "Use a fresh database");
});
test.afterEach(async () => {
  await db.artist.deleteMany({ where: { slug: { startsWith: prefix } } });
  await db.formerArtist.deleteMany({ where: { slug: { startsWith: prefix } } });
  await db.operationalState.deleteMany({ where: { key } });
  sources.clear();
});
test.after(() => db.$disconnect());

async function createArtist(name: string, source: Omit<Source, "item">) {
  const musicBrainzId = randomUUID();
  const item = `Q${parseInt(musicBrainzId.slice(0, 8), 16)}`;
  const spotifyId = spotifyIdOf(musicBrainzId);
  const { id, slug } = await db.artist.create({
    data: {
      slug: `${prefix}-${name}`,
      name: `${prefix} ${name}`,
      recentSetlists: [],
      freshness: {},
      identityState: "LINKED",
      identities: {
        create: [
          { provider: "musicbrainz", externalId: musicBrainzId },
          { provider: "spotify", externalId: spotifyId },
        ],
      },
      links: {
        create: {
          label: "Spotify",
          url: `https://open.spotify.com/artist/${spotifyId}`,
          source: "spotify",
          verified: true,
          position: 0,
        },
      },
    },
  });
  const stored = { item, ...source };
  sources.set(musicBrainzId, stored);
  return { id, slug, source: stored };
}

const byItem = (item: string) =>
  sources.entries().find(([, source]) => source.item === item) ?? assert.fail(item);
const requests: MediaSources = {
  fetchMusicBrainz: async (id) => musicBrainzAnswer(id, sources.get(id)!.item, []),
  fetchWikidata: async (item) => {
    const [id, { picture, articles, modified = "2026-01-01T00:00:00Z" }] = byItem(item);
    const answer = wikidataAnswer(item, id, picture ? [["P18", `${picture}.jpg`]] : []);
    const sitelinks = Object.fromEntries(
      Object.keys(articles).map((language) => [`${language}wiki`, { title: item }]),
    );
    return { entities: { [item]: { ...answer.entities[item], modified, sitelinks } } };
  },
  fetchCommonsFile: async (name) => {
    const { license = "cc-by-sa-4.0", replaced = "2026-01-01T00:00:00Z" } = sources
      .values()
      .find(({ picture }) => `${picture}.jpg` === name)!;
    const sha1 = createHash("sha1").update(name).digest("hex");
    return commonsAnswer(
      { License: license },
      { sha1, thumburl: `https://upload.wikimedia.org/${name}`, timestamp: replaced },
    );
  },
  copyPicture: async (url) => {
    downloads.push(url);
    const background = `#${createHash("sha1").update(url).digest("hex").slice(0, 6)}`;
    const image = sharp({ create: { width: 960, height: 480, channels: 3, background } });
    return scalePicture(await image.jpeg().toBuffer());
  },
  fetchArticle: async (_language, title) => articleAnswer(title, [[5, "2026-06-01T00:00:00Z"]]),
  fetchIntroduction: async (language) => {
    const [text] = [...sources.values()].flatMap(({ articles }) => articles[language] ?? []);
    return introductionAnswer(`<p>${text}</p>`);
  },
};

async function checkOnDay(day: number) {
  downloads.length = 0;
  const now = new Date(start + day * 86_400_000);
  const store = await claimOperationalState(databaseOf(db), key);
  try {
    return await runArtistMedia({
      database: databaseOf(db),
      store,
      sources: requests,
      pause: async () => {},
      now: () => now,
      deadline: now.getTime() + 60_000,
      longestWaitMs: 60_000,
    });
  } finally {
    await store.release();
  }
}
const request = (url: string, headers = {}) =>
  GET(new Request(`https://loud.example.test${url}`, { headers }), {
    params: Promise.resolve({ filename: url.split("/").at(-1)! }),
  });
const audits = (resourceKey: string, action = "ARTIST_MEDIA_PUBLICATION") =>
  db.adminAuditEntry.count({ where: { action, resourceKey } });
const english = "This invented band from Testville has played loud music since 1999.";
const german = "Diese erfundene Band aus Testheim spielt seit 1999 laute Musik.";

test("a picture and texts are published, replaced and withdrawn with their sources", async () => {
  const { slug, source } = await createArtist("band", {
    picture: "First",
    articles: { en: english, de: german },
  });
  const first = await checkOnDay(0);
  assert.partialDeepStrictEqual(first, { checked: 1, failed: 0, changed: 1, withPicture: 1 });
  assert.deepEqual(first.withText, { de: 1, en: 1 });
  const media = await readArtistMedia(slug, databaseOf(db));
  assert.deepEqual(media?.texts.de, {
    text: german,
    title: "Band",
    sourceUrl: "https://de.wikipedia.org/w/index.php?title=Band&oldid=5",
  });
  assert.equal(media.texts.ru, undefined);
  assert(media.picture);
  const { url, ...names } = media.picture;
  assert.deepEqual(names, {
    width: 640,
    height: 320,
    author: "Jane Doe",
    license: "CC BY-SA 4.0",
    licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Band.jpg",
  });
  const served = await request(url);
  assert.deepEqual([served.status, served.headers.get("content-type")], [200, "image/webp"]);
  const { width, format } = await sharp(await served.arrayBuffer()).metadata();
  assert.deepEqual([width, format], [640, "webp"]);
  const etag = served.headers.get("etag")!;
  assert.equal((await request(url, { "if-none-match": etag })).status, 304);

  // Not due yet, then the same file: nothing is downloaded or recorded again.
  assert.equal((await checkOnDay(13)).checked, 0);
  assert.partialDeepStrictEqual(await checkOnDay(14), { checked: 1, changed: 0 });
  assert.deepEqual([downloads.length, await audits(slug)], [0, 1]);

  source.picture = "Second";
  delete source.articles.de;
  assert.equal((await checkOnDay(28)).changed, 1);
  const next = await readArtistMedia(slug, databaseOf(db));
  assert.deepEqual(Object.keys(next!.texts), ["en"]);
  assert.notEqual(next!.picture!.url, url);
  // The replaced copy is deleted and no longer served, also to a browser that has it.
  assert.equal((await request(url)).status, 404);
  assert.equal((await request(url, { "if-none-match": etag })).status, 404);
  assert.equal(await db.assetBlob.count({ where: { sha256: etag.replaceAll('"', "") } }), 0);

  source.license = "cc-by-nc-4.0";
  source.articles = {};
  await checkOnDay(42);
  assert.equal(await readArtistMedia(slug, databaseOf(db)), undefined);
  assert.equal(await audits(slug), 3);
});

test("a changed item waits a day, and an artist without its identity loses the media", async () => {
  const { id, slug, source } = await createArtist("changed", { articles: { en: english } });
  source.modified = new Date(start - 3_600_000).toISOString();
  assert.partialDeepStrictEqual(await checkOnDay(0), { checked: 0, deferred: 1 });
  assert.equal(await readArtistMedia(slug, databaseOf(db)), undefined);
  assert.equal((await checkOnDay(1)).changed, 1);
  assert.equal((await readArtistMedia(slug, databaseOf(db)))?.texts.en?.text, english);
  await db.artistIdentity.deleteMany({ where: { artistId: id, provider: "musicbrainz" } });
  assert.equal((await checkOnDay(2)).changed, 1);
  assert.equal(await readArtistMedia(slug, databaseOf(db)), undefined);
});

test("a picture stays while its replacement is younger than a day", async () => {
  const { slug, source } = await createArtist("replaced", { picture: "Old", articles: {} });
  await checkOnDay(0);
  const { url } = (await readArtistMedia(slug, databaseOf(db)))!.picture!;
  source.picture = "New";
  source.replaced = new Date(start + 14 * 86_400_000 - 3_600_000).toISOString();
  assert.partialDeepStrictEqual(await checkOnDay(14), { checked: 0, deferred: 1, changed: 0 });
  assert.equal((await readArtistMedia(slug, databaseOf(db)))!.picture!.url, url);
  assert.partialDeepStrictEqual(await checkOnDay(15), { checked: 1, changed: 1 });
  assert.notEqual((await readArtistMedia(slug, databaseOf(db)))!.picture!.url, url);
});

test("withheld media stay away until they are allowed again, also in a joined record", async () => {
  const { slug } = await createArtist("complaint", { picture: "Own", articles: { en: english } });
  await checkOnDay(0);
  const { url } = (await readArtistMedia(slug, databaseOf(db)))!.picture!;
  const withhold = (reason: string | null) =>
    withholdArtistMedia(databaseOf(db), { slug, reason, actorLabel: "test" });
  assert.deepEqual(await withhold("Complaint of the author"), { status: "withheld" });
  assert.deepEqual(await withhold("Complaint of the author"), { status: "unchanged" });
  assert.equal(await readArtistMedia(slug, databaseOf(db)), undefined);
  assert.equal((await request(url)).status, 404);
  assert.equal((await checkOnDay(1)).checked, 0);
  assert.equal(await audits(slug, "ARTIST_MEDIA_WITHHELD"), 1);

  const into = await createArtist("whole", { picture: "Other", articles: { en: english } });
  await checkOnDay(1);
  const other = (await readArtistMedia(into.slug, databaseOf(db)))!.picture!;
  await db.artistIdentity.deleteMany({ where: { artistId: into.id } });
  await db.artistLink.deleteMany({ where: { artistId: into.id } });
  const names = { from: slug, into: into.slug, actorLabel: "test", evidence: "test" };
  await joinArtists(databaseOf(db), names, true);
  assert.equal((await checkOnDay(2)).checked, 0);
  assert.equal(await readArtistMedia(into.slug, databaseOf(db)), undefined);
  assert.equal((await request(other.url)).status, 404);
  await withholdArtistMedia(databaseOf(db), { slug: into.slug, reason: null, actorLabel: "test" });
  assert.equal((await checkOnDay(3)).checked, 1);
});
