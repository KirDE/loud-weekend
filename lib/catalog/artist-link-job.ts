import type { PrismaClient } from "@prisma/client";
import { linkNetwork } from "../artist-links.ts";
import { artistBatch } from "./artist-batch.ts";
import { checkArtistLink } from "./artist-link-check.ts";
import {
  linkIdentity,
  linkKind,
  type LinkSources,
  publishArtistLinks,
} from "./artist-link-publication.ts";
import { agreedAddresses, musicBrainzLinks, wikidataLinks } from "./artist-link-sources.ts";
import type { claimOperationalState } from "./operational-state.ts";

const linkCheckDays = 14;
// One wrong answer must not hide a working link for two weeks.
const withdrawnCheckDays = 1;
type State = {
  enrichmentRun?: { pausedUntil?: string | null };
  linkRun?: { failedChecks?: Record<string, string> };
};

/**
 * Requests every address of due artists that is or becomes public, oldest check first. It reads
 * MusicBrainz and Wikidata only for an artist with a verified identity.
 */
export async function runArtistLinks({
  db,
  store,
  fetchMusicBrainz,
  fetchWikidata,
  checkLink = checkArtistLink,
  pause,
  now = () => new Date(),
  deadline,
  longestWaitMs,
  // Hourly runs work through 1200 artists in less than three days.
  maxArtists = 20,
}: {
  db: PrismaClient;
  store: Pick<Awaited<ReturnType<typeof claimOperationalState>>, "key" | "owner" | "save">;
  fetchMusicBrainz: (musicBrainzId: string) => Promise<unknown>;
  fetchWikidata: (item: string) => Promise<unknown>;
  checkLink?: typeof checkArtistLink;
  /** Keeps the request distance of MusicBrainz. */
  pause: () => Promise<void>;
  now?: () => Date;
  deadline: number;
  longestWaitMs: number;
  maxArtists?: number;
}) {
  const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key: store.key } });
  const state = payload as State;
  let pausedUntil = state.enrichmentRun?.pausedUntil ?? null;
  const artists = await db.artist.findMany({
    // A verified identity includes a verified Spotify link.
    where: { links: { some: { verified: true } } },
    select: {
      id: true,
      linksCheckedAt: true,
      identityState: true,
      identities: { select: { provider: true, externalId: true } },
      links: {
        where: { verified: true },
        select: { label: true, url: true, source: true, verified: true, withdrawnReason: true },
      },
    },
    orderBy: { slug: "asc" },
  });
  const batch = artistBatch({
    artists: artists.filter((artist) => linkIdentity(artist) || artist.links.some(linkKind)),
    checkedAt: (artist) => artist.linksCheckedAt,
    failedChecks: state.linkRun?.failedChecks,
    maxRequests: maxArtists,
  });
  const run = { checked: 0, failed: 0, deferred: 0, changed: 0 };
  for (const artist of batch.artists) {
    const time = now();
    const { linksCheckedAt, links } = artist;
    const days = links.some((link) => link.withdrawnReason) ? withdrawnCheckDays : linkCheckDays;
    if (linksCheckedAt && linksCheckedAt.getTime() + days * 86_400_000 > time.getTime()) continue;
    const stopped = Date.parse(pausedUntil ?? "") > time.getTime() || time.getTime() >= deadline;
    if (stopped || !batch.startRequest(artist, time)) {
      run.deferred++;
      continue;
    }
    const identity = linkIdentity(artist);
    let sources: LinkSources | null = null;
    try {
      if (identity) {
        const { musicBrainzId } = identity;
        await pause();
        const { addresses, item } = musicBrainzLinks(
          await fetchMusicBrainz(musicBrainzId),
          identity,
        );
        const wikidata = item ? wikidataLinks(await fetchWikidata(item), musicBrainzId) : [];
        sources = { identity, musicBrainz: addresses, wikidata, wikidataItem: item };
      }
    } catch (error) {
      // Never log provider text. The next runs request this artist again.
      run.failed++;
      const wait = (error as { cause?: { requestedWait?: number } }).cause?.requestedWait ?? 0;
      if (wait > longestWaitMs) pausedUntil = new Date(now().getTime() + wait).toISOString();
      continue;
    }
    const agreed = sources ? agreedAddresses(sources.musicBrainz, sources.wikidata) : [];
    const urls = new Set([...agreed, ...links.filter(linkKind)].map(({ url }) => url));
    const answers = Object.fromEntries(
      await Promise.all([...urls].map(async (url) => [url, await checkLink(url)] as const)),
    );
    const check = { artistId: artist.id, sources, answers, checkedAt: now() };
    if (await publishArtistLinks(db, store, check)) run.changed++;
    batch.stored(artist);
    run.checked++;
  }
  await store.save({
    ...state,
    enrichmentRun: { ...state.enrichmentRun, pausedUntil },
    linkRun: { ...run, checkedAt: now().toISOString(), failedChecks: batch.failedChecks() },
  });
  return { ...run, ...(await linkCoverage(db)) };
}

/** How many artists have a public website and a public social profile. */
async function linkCoverage(db: PrismaClient) {
  const links = await db.artistLink.findMany({
    where: { verified: true, withdrawnReason: null },
    select: { artistId: true, label: true, url: true },
  });
  const artists = (counted: (link: (typeof links)[number]) => boolean) =>
    new Set(links.filter(counted).map(({ artistId }) => artistId)).size;
  return {
    withWebsite: artists((link) => linkKind(link) === "Website"),
    withSocialProfile: artists(({ url }) => linkNetwork(url) !== null),
  };
}
