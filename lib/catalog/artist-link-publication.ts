import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { linkNetwork, officialSiteLabel } from "../artist-links.ts";
import { verifiedSpotifyArtistId } from "../artist-spotify-identity.ts";
import type { LinkAnswer } from "./artist-link-check.ts";
import {
  agreedAddresses,
  type ArtistLinkAddress,
  type ArtistLinkKind,
  type LinkIdentity,
} from "./artist-link-sources.ts";

export type LinkSources = {
  identity: LinkIdentity;
  musicBrainz: ArtistLinkAddress[];
  wikidata: ArtistLinkAddress[];
  wikidataItem: string | null;
};

type Link = {
  label: string;
  url: string;
  source: string;
  verified: boolean;
  automatic: boolean;
  withdrawnReason: string | null;
};
const shown = ({ label, url, source, verified, automatic, withdrawnReason }: Link): Link => ({
  label,
  url,
  source,
  verified,
  automatic,
  withdrawnReason,
});

/** Null for a link that this rule does not know, for example the Spotify identity. */
export const linkKind = ({ label, url }: { label: string; url: string }): ArtistLinkKind | null =>
  linkNetwork(url) ?? (label === officialSiteLabel ? "Website" : null);

/** The identity that MusicBrainz must confirm. Without it the sources are not read. */
export function linkIdentity(
  artist: Parameters<typeof verifiedSpotifyArtistId>[0],
): LinkIdentity | null {
  const spotifyId = verifiedSpotifyArtistId(artist);
  const musicBrainz = artist.identities.find(({ provider }) => provider === "musicbrainz");
  return spotifyId && musicBrainz ? { musicBrainzId: musicBrainz.externalId, spotifyId } : null;
}

/** An outage changes nothing: a published link stays, and a new one waits for the next check. */
function withdrawal(answer: LinkAnswer | undefined, before: Link | undefined) {
  if (answer === "works") return null;
  if (answer === "gone" || answer === "foreign") return answer;
  return before?.verified ? before.withdrawnReason : "unknown";
}

/**
 * The website or the network that an editor has decided or is about to decide, also before a join, and
 * whether an automatic link shows an address that an editor has refused on the other record.
 */
async function editorialDecisions(tx: Prisma.TransactionClient, slugs: string[], links: Link[]) {
  const changes = await tx.adminChange.findMany({
    where: {
      resourceKind: "ARTIST",
      resourceKey: { in: slugs },
      field: { in: ["officialUrl", "socialProfile"] },
    },
    select: { field: true, afterValue: true, status: true },
  });
  const decisions = changes.map(({ field, afterValue, status }) => {
    const website = field === "officialUrl";
    const url = String(website ? afterValue : (afterValue as { url?: unknown } | null)?.url);
    return { kind: website ? ("Website" as const) : linkNetwork(url), url, status };
  });
  const kinds = new Set<ArtistLinkKind | null>(decisions.map(({ kind }) => kind));
  for (const link of links)
    if (!link.automatic && (link.verified || link.source !== "musicbrainz")) {
      kinds.add(linkKind(link));
      if (link.label === officialSiteLabel) kinds.add("Website");
    }
  const refused = (link: Link) => {
    const outcomes = decisions
      .filter(({ kind, url }) => kind === linkKind(link) && url === link.url)
      .map(({ status }) => status);
    return link.automatic && outcomes.includes("REJECTED") && !outcomes.includes("APPROVED");
  };
  return { kinds, refused };
}

/**
 * Applies one check of an artist: publishes the addresses that both sources name, withdraws those
 * that no longer work, and leaves the other MusicBrainz addresses for the editorial review.
 * Without sources it keeps the stored links and only applies the answers.
 */
export async function publishArtistLinks(
  db: PrismaClient,
  lease: { key: string; owner: string },
  check: {
    artistId: string;
    sources: LinkSources | null;
    answers: Record<string, LinkAnswer>;
    checkedAt: Date;
  },
) {
  const { artistId, sources, answers, checkedAt } = check;
  return db.$transaction(
    async (tx) => {
      const held = await tx.$queryRaw<{ key: string }[]>`
        SELECT key FROM "OperationalState" WHERE key = ${lease.key} AND "leaseOwner" = ${lease.owner}
        AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`;
      if (held.length !== 1) throw new Error("Operational state lease lost");
      const artist = await tx.artist.findUnique({
        where: { id: artistId },
        include: {
          identities: true,
          links: { orderBy: { position: "asc" } },
          formerArtists: { select: { slug: true } },
        },
      });
      // The identity changed after the sources were read.
      if (!artist || !isDeepStrictEqual(linkIdentity(artist), sources?.identity ?? null))
        return false;
      const slugs = [artist, ...artist.formerArtists].map(({ slug }) => slug);
      const { kinds: editorial, refused } = await editorialDecisions(tx, slugs, artist.links);
      const before = artist.links.filter((link) => linkKind(link));
      const after: Link[] = before
        .filter((link) => !sources || editorial.has(linkKind(link)))
        .map((link) => ({
          ...shown(link),
          ...(refused(link) && { source: "musicbrainz", verified: false, automatic: false }),
          withdrawnReason:
            link.verified && !refused(link) ? withdrawal(answers[link.url], link) : null,
        }));
      const agreed = sources ? agreedAddresses(sources.musicBrainz, sources.wikidata) : [];
      for (const address of sources?.musicBrainz ?? []) {
        if (editorial.has(address.kind)) continue;
        const { kind, url } = address;
        const verified = agreed.includes(address);
        const previous = before.find((link) => link.url === url);
        after.push({
          label: kind === "Website" ? officialSiteLabel : "Social profile",
          url,
          source: verified && kind === "Website" ? "official" : "musicbrainz",
          verified,
          automatic: verified,
          withdrawnReason: verified ? withdrawal(answers[url], previous) : null,
        });
      }
      const urls = new Set(after.map(({ url }) => url));
      await tx.artistLink.deleteMany({
        where: { id: { in: before.filter(({ url }) => !urls.has(url)).map(({ id }) => id) } },
      });
      let position = Math.max(-1, ...artist.links.map((link) => link.position));
      for (const link of after)
        await tx.artistLink.upsert({
          where: { artistId_url: { artistId, url: link.url } },
          create: { artistId, ...link, position: ++position },
          update: link,
        });
      const proof = { artistId, field: "links" };
      if (sources)
        await tx.artistProvenance.deleteMany({
          where: { ...proof, source: { in: ["musicbrainz", "wikidata"] } },
        });
      if (sources && agreed.some(({ kind }) => !editorial.has(kind))) {
        const last = await tx.artistProvenance.aggregate({
          where: { artistId },
          _max: { position: true },
        });
        const next = (last._max.position ?? -1) + 1;
        const musicBrainzUrl = `https://musicbrainz.org/artist/${sources.identity.musicBrainzId}`;
        const wikidataUrl = `https://www.wikidata.org/wiki/${sources.wikidataItem}`;
        await tx.artistProvenance.createMany({
          data: [
            { ...proof, source: "musicbrainz", url: musicBrainzUrl, checkedAt, position: next },
            { ...proof, source: "wikidata", url: wikidataUrl, checkedAt, position: next + 1 },
          ],
        });
      }
      await tx.artist.update({ where: { id: artistId }, data: { linksCheckedAt: checkedAt } });
      const byUrl = (links: Link[]) =>
        links.map(shown).toSorted((a, b) => (a.url < b.url ? -1 : 1));
      const [beforeValue, afterValue] = [byUrl(before), byUrl(after)];
      if (JSON.stringify(beforeValue) === JSON.stringify(afterValue)) return false;
      await tx.adminAuditEntry.create({
        data: {
          actorLabel: "automatic-artist-links",
          action: "ARTIST_LINK_PUBLICATION",
          resourceKind: "ARTIST",
          resourceKey: artist.slug,
          beforeValue,
          afterValue,
          evidence: { ...sources, answers },
        },
      });
      return true;
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}
