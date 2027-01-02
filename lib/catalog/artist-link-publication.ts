import { isDeepStrictEqual } from "node:util";
import { linkNetwork, officialSiteLabel } from "../artist-links.ts";
import { verifiedSpotifyArtistId } from "../artist-spotify-identity.ts";
import type { Database, DatabaseReader } from "../database.ts";
import type { LinkAnswer } from "./artist-link-check.ts";
import {
  agreedAddresses,
  type ArtistLinkAddress,
  type ArtistLinkKind,
  type LinkIdentity,
} from "./artist-link-sources.ts";
import { type Lease, requireLease } from "./operational-state.ts";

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
async function editorialDecisions({ orm }: DatabaseReader, slugs: string[], links: Link[]) {
  const changes = await orm.public.AdminChange.where({ resourceKind: "ARTIST" })
    .where((change) => change.resourceKey.in(slugs))
    .where((change) => change.field.in(["officialUrl", "socialProfile"]))
    .select("field", "afterValue", "status")
    .all();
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
  database: Database,
  lease: Lease,
  check: {
    artistId: string;
    sources: LinkSources | null;
    answers: Record<string, LinkAnswer>;
    checkedAt: Date;
  },
) {
  const { artistId, sources, answers, checkedAt } = check;
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, Artist, ArtistLink, ArtistProvenance } = tx.orm.public;
      await requireLease(tx, lease);
      const artist = await Artist.where({ id: artistId })
        .include("identities")
        .include("links", (rows) => rows.orderBy((link) => link.position.asc()))
        .include("formerArtists", (rows) => rows.select("slug"))
        .first();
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
      const gone = before.filter(({ url }) => !urls.has(url)).map(({ id }) => id);
      await ArtistLink.where((link) => link.id.in(gone)).deleteAll();
      let position = Math.max(-1, ...artist.links.map((link) => link.position));
      for (const link of after)
        await ArtistLink.upsert({
          create: { artistId, ...link, position: ++position },
          update: link,
          conflictOn: ["artistId", "url"],
        });
      const proof = { artistId, field: "links" };
      if (sources)
        await ArtistProvenance.where(proof)
          .where((row) => row.source.in(["musicbrainz", "wikidata"]))
          .deleteAll();
      if (sources && agreed.some(({ kind }) => !editorial.has(kind))) {
        const { last } = await ArtistProvenance.where({ artistId }).aggregate((rows) => ({
          last: rows.max("position"),
        }));
        const next = (last ?? -1) + 1;
        const musicBrainzUrl = `https://musicbrainz.org/artist/${sources.identity.musicBrainzId}`;
        const wikidataUrl = `https://www.wikidata.org/wiki/${sources.wikidataItem}`;
        await ArtistProvenance.createAll([
          { ...proof, source: "musicbrainz", url: musicBrainzUrl, checkedAt, position: next },
          { ...proof, source: "wikidata", url: wikidataUrl, checkedAt, position: next + 1 },
        ]);
      }
      await Artist.where({ id: artistId }).updateAll({ linksCheckedAt: checkedAt });
      const byUrl = (links: Link[]) =>
        links.map(shown).toSorted((a, b) => (a.url < b.url ? -1 : 1));
      const [beforeValue, afterValue] = [byUrl(before), byUrl(after)];
      if (JSON.stringify(beforeValue) === JSON.stringify(afterValue)) return false;
      await AdminAuditEntry.create({
        actorLabel: "automatic-artist-links",
        action: "ARTIST_LINK_PUBLICATION",
        resourceKind: "ARTIST",
        resourceKey: artist.slug,
        beforeValue,
        afterValue,
        evidence: { ...sources, answers },
      });
      return true;
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}
