import type { Database } from "../database.ts";
import { type Language, supportedLanguages } from "../language-preference.ts";
import { artistBatch } from "./artist-batch.ts";
import { linkIdentity } from "./artist-link-publication.ts";
import { musicBrainzLinks, wikidataMedia } from "./artist-link-sources.ts";
import {
  type ArtistMedia,
  type PictureCopy,
  publishArtistMedia,
} from "./artist-media-publication.ts";
import {
  commonsPicture,
  introduction,
  settledMs,
  settledRevision,
} from "./artist-media-sources.ts";
import type { claimOperationalState } from "./operational-state.ts";

const mediaCheckDays = 14;
const nothing = (): ArtistMedia => ({ picture: null, texts: { en: null, de: null, ru: null } });
type State = {
  enrichmentRun?: { pausedUntil?: string | null };
  mediaRun?: { failedChecks?: Record<string, string> };
};
export type MediaSources = {
  fetchMusicBrainz: (musicBrainzId: string) => Promise<unknown>;
  fetchWikidata: (item: string) => Promise<unknown>;
  fetchCommonsFile: (name: string) => Promise<unknown>;
  copyPicture: (url: string) => Promise<PictureCopy | null>;
  fetchArticle: (language: Language, title: string) => Promise<unknown>;
  fetchIntroduction: (language: Language, revision: number) => Promise<unknown>;
};

/**
 * Reads the picture and the Wikipedia texts of due artists, oldest check first. The artist must have
 * the confirmed identity that docs/db-artist-enrichment-publication.md#official-links describes.
 */
export async function runArtistMedia({
  database,
  store,
  sources,
  pause,
  now = () => new Date(),
  deadline,
  longestWaitMs,
  maxArtists = 40,
}: {
  database: Database;
  store: Pick<Awaited<ReturnType<typeof claimOperationalState>>, "key" | "owner" | "save">;
  sources: MediaSources;
  /** Keeps the request distance of MusicBrainz. */
  pause: () => Promise<void>;
  now?: () => Date;
  deadline: number;
  longestWaitMs: number;
  maxArtists?: number;
}) {
  const { Artist, OperationalState } = database.orm.public;
  const { payload } = await OperationalState.where({ key: store.key }).firstOrThrow();
  const state = payload as State;
  let pausedUntil = state.enrichmentRun?.pausedUntil ?? null;
  const artists = await Artist.where((artist) => artist.mediaWithheldReason.isNull())
    .orderBy((artist) => artist.slug.asc())
    .select("id", "mediaCheckedAt", "identityState")
    .include("identities", (rows) => rows.select("provider", "externalId"))
    .include("links", (rows) => rows.select("source", "url", "verified"))
    .include("picture", (rows) => rows.select("fileSha1"))
    .include("texts", (rows) => rows.select("language"))
    .all();
  const batch = artistBatch({
    // Without its identity an artist also loses what was published for it.
    artists: artists.filter(
      (artist) => linkIdentity(artist) || artist.picture || artist.texts.length,
    ),
    checkedAt: (artist) => artist.mediaCheckedAt,
    failedChecks: state.mediaRun?.failedChecks,
    maxRequests: maxArtists,
  });
  const run = { checked: 0, failed: 0, deferred: 0, changed: 0 };
  for (const artist of batch.artists) {
    const time = now();
    const { mediaCheckedAt } = artist;
    const identity = linkIdentity(artist);
    const dueAt = (mediaCheckedAt?.getTime() ?? 0) + mediaCheckDays * 86_400_000;
    if (identity && dueAt > time.getTime()) continue;
    const stopped = Date.parse(pausedUntil ?? "") > time.getTime() || time.getTime() >= deadline;
    if (stopped || !batch.startRequest(artist, time)) {
      run.deferred++;
      continue;
    }
    try {
      let wikidataItem: string | null = null;
      let media: ArtistMedia = nothing();
      if (identity) {
        await pause();
        wikidataItem = musicBrainzLinks(
          await sources.fetchMusicBrainz(identity.musicBrainzId),
          identity,
        ).item;
        const named =
          wikidataItem &&
          wikidataMedia(await sources.fetchWikidata(wikidataItem), identity.musicBrainzId);
        // Somebody has just changed the item. A later run reads what is left of the change.
        if (named && time.getTime() - named.modifiedAt.getTime() < settledMs) {
          run.deferred++;
          continue;
        }
        if (wikidataItem && named) {
          const picture = await readPicture(sources, named.picture, artist.picture?.fileSha1, time);
          // The same for a file. Until then the page keeps the picture that it has.
          if (picture === undefined) {
            run.deferred++;
            continue;
          }
          media = {
            picture,
            texts: await readTexts(sources, named.article, wikidataItem, time),
          };
        }
      }
      const check = { artistId: artist.id, identity, wikidataItem, media, checkedAt: now() };
      if (await publishArtistMedia(database, store, check)) run.changed++;
    } catch (error) {
      // Never log provider text. The next runs request this artist again.
      run.failed++;
      const wait = (error as { cause?: { requestedWait?: number } }).cause?.requestedWait ?? 0;
      if (wait > longestWaitMs) pausedUntil = new Date(now().getTime() + wait).toISOString();
      continue;
    }
    batch.stored(artist);
    run.checked++;
  }
  await store.save({
    ...state,
    enrichmentRun: { ...state.enrichmentRun, pausedUntil },
    mediaRun: { ...run, checkedAt: now().toISOString(), failedChecks: batch.failedChecks() },
  });
  return { ...run, ...(await mediaCoverage(database)) };
}

async function readPicture(
  { fetchCommonsFile, copyPicture }: MediaSources,
  name: string | null,
  storedSha1: string | undefined,
  now: Date,
): Promise<ArtistMedia["picture"] | undefined> {
  const picture = name && commonsPicture(await fetchCommonsFile(name), now);
  if (!picture) return picture === undefined ? undefined : null;
  const { downloadUrl, ...names } = picture;
  if (names.sha1 === storedSha1) return names;
  const copy = await copyPicture(downloadUrl);
  return copy && { ...names, copy };
}

async function readTexts(
  { fetchArticle, fetchIntroduction }: MediaSources,
  article: (language: Language) => string | null,
  item: string,
  now: Date,
) {
  const texts: ArtistMedia["texts"] = {};
  for (const language of supportedLanguages) {
    const title = article(language);
    const settled =
      title && settledRevision(await fetchArticle(language, title), language, item, now);
    if (settled === undefined) continue;
    const text =
      settled && introduction(await fetchIntroduction(language, settled.revision), language);
    texts[language] =
      settled && text ? { text, title: settled.title, revisionId: settled.revision } : null;
  }
  return texts;
}

/** How many artists have a picture and a text in each language. */
async function mediaCoverage({ orm }: Database) {
  const { ArtistPicture, ArtistText } = orm.public;
  const pictures = await ArtistPicture.aggregate((rows) => ({ count: rows.count() }));
  const texts = await ArtistText.groupBy("language").aggregate((rows) => ({ count: rows.count() }));
  return {
    withPicture: pictures.count,
    withText: Object.fromEntries(texts.map(({ language, count }) => [language, count])),
  };
}
