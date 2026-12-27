import { z } from "zod";
import { type ArtistNetwork, linkNetwork } from "../artist-links.ts";
import type { Language } from "../language-preference.ts";
import { publicOrigin } from "../ingestion/public-page-route.mjs";

export type ArtistLinkKind = ArtistNetwork | "Website";
export type ArtistLinkAddress = { kind: ArtistLinkKind; url: string };
export type LinkIdentity = { musicBrainzId: string; spotifyId: string };

const tracking = /^(?:utm_\w+|fbclid|gclid|igshid|igsh|mc_[ce]id|mibextid|ref|ref_src|si)$/i;
const profiles: Record<ArtistNetwork, { path: RegExp; address: (name: string) => string }> = {
  Instagram: {
    path: /^\/([a-z0-9._]{1,30})$/i,
    address: (name) => `https://www.instagram.com/${name}/`,
  },
  Facebook: {
    path: /^\/([a-z0-9.]{5,50})$/i,
    address: (name) => `https://www.facebook.com/${name}`,
  },
  X: { path: /^\/([a-z0-9_]{1,15})$/i, address: (name) => `https://x.com/${name}` },
  TikTok: {
    path: /^\/(@[a-z0-9._]{2,24})$/i,
    address: (name) => `https://www.tiktok.com/${name}`,
  },
  YouTube: {
    path: /^\/(@[\w.-]{3,30}|channel\/UC[\w-]{22})$/,
    address: (name) => `https://www.youtube.com/${name}`,
  },
};

/** The one spelling of a website or profile address, or null if it matches no known pattern. */
export function artistLinkAddress(value: string): ArtistLinkAddress | null {
  const url = URL.parse(value);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.port)
    return null;
  // Only an address that answers over HTTPS is published later.
  url.protocol = "https:";
  for (const name of new Set(url.searchParams.keys()))
    if (tracking.test(name)) url.searchParams.delete(name);
  if (url.search) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const network = linkNetwork(url.href);
  if (!network)
    return publicOrigin(url.origin) ? { kind: "Website", url: url.origin + (path || "/") } : null;
  const name = profiles[network].path.exec(path)?.[1];
  if (!name) return null;
  // Only the channel IDs of YouTube depend on upper and lower case.
  const spelling = name.startsWith("channel/") ? name : name.toLowerCase();
  return { kind: network, url: profiles[network].address(spelling) };
}

const comparable = ({ url }: ArtistLinkAddress) => url.replace("https://www.", "https://");

function addresses(values: string[]) {
  const found = values.map(artistLinkAddress).filter((address) => address !== null);
  return found.filter(
    (address, index) =>
      found.findIndex((other) => comparable(other) === comparable(address)) === index,
  );
}

const musicBrainzArtist = z.object({
  id: z.string(),
  relations: z.array(
    z.object({
      type: z.string(),
      ended: z.boolean().optional(),
      url: z.object({ resource: z.string().max(2048) }).optional(),
    }),
  ),
});

/**
 * The current addresses of a MusicBrainz artist, and the Wikidata item that it names. The stored
 * MusicBrainz ID can come from a name alone. So the item counts only if MusicBrainz also names the
 * verified Spotify artist. Without an item no address is published.
 */
export function musicBrainzLinks(answer: unknown, { musicBrainzId, spotifyId }: LinkIdentity) {
  const artist = musicBrainzArtist.parse(answer);
  // MusicBrainz answers with another ID after it merged the artist with another one.
  const relations = artist.id === musicBrainzId ? artist.relations : [];
  const current = (type: string) =>
    relations
      .filter((relation) => relation.type === type && !relation.ended && relation.url)
      .map(({ url }) => url!.resource);
  const spotifyUrl = `https://open.spotify.com/artist/${spotifyId}`;
  const sameArtist = relations.some(({ url }) => url?.resource === spotifyUrl);
  // A profile on a network that is not known here is not a website.
  const profiles = ["social network", "youtube"].flatMap(current).filter(linkNetwork);
  const items = current("wikidata").map(
    (url) => /^https?:\/\/www\.wikidata\.org\/wiki\/(Q\d+)$/.exec(url)?.[1],
  );
  return {
    addresses: addresses([...current("official homepage"), ...profiles]),
    item: sameArtist && items.length === 1 ? (items[0] ?? null) : null,
  };
}

const statement = z.object({
  rank: z.enum(["preferred", "normal", "deprecated"]),
  mainsnak: z.object({ datavalue: z.object({ value: z.unknown() }).optional() }),
  qualifiers: z.record(z.string(), z.unknown()).optional(),
  references: z.array(z.unknown()).optional(),
});
type Statement = z.infer<typeof statement>;
const wikidataAnswer = z.object({
  entities: z.record(
    z.string(),
    // An item without statements has an empty list here.
    z.object({
      modified: z.string().optional(),
      claims: z.record(z.string(), z.array(statement)).or(z.tuple([])).optional(),
      sitelinks: z
        .record(z.string(), z.object({ title: z.string().max(255) }))
        .or(z.tuple([]))
        .optional(),
    }),
  ),
});
const identifier = { musicBrainzArtist: "P434", musicBrainz: "Q14005", endTime: "P582" };
const addressStatements: Record<string, (value: string) => string> = {
  P856: (url) => url,
  P2003: (name) => `https://www.instagram.com/${name}`,
  P2013: (name) => `https://www.facebook.com/${name}`,
  P2002: (name) => `https://x.com/${name}`,
  P7085: (name) => `https://www.tiktok.com/@${name}`,
  P11245: (name) => `https://www.youtube.com/@${name}`,
  P2397: (id) => `https://www.youtube.com/channel/${id}`,
};

/** A statement whose references all name MusicBrainz is a copy and not a second source. */
function copiesMusicBrainz({ references = [] }: Statement) {
  const { musicBrainz, musicBrainzArtist } = identifier;
  const named = [`"${musicBrainz}"`, `"${musicBrainzArtist}"`, "musicbrainz.org"];
  return (
    references.length > 0 &&
    references.every((reference) => {
      const text = JSON.stringify(reference);
      return named.some((name) => text.includes(name));
    })
  );
}

const values = (statements: Statement[]) =>
  statements
    .map(({ mainsnak }) => mainsnak.datavalue?.value)
    .filter((value) => typeof value === "string");

/** The current statements and the articles of a Wikidata item, or null unless it states exactly this artist. */
function wikidataArtist(answer: unknown, musicBrainzId: string) {
  const [entity] = Object.values(wikidataAnswer.parse(answer).entities);
  const claims = (entity?.claims ?? {}) as Record<string, Statement[]>;
  const current = (property: string) => {
    const valid = (claims[property] ?? []).filter(
      ({ rank, qualifiers }) => rank !== "deprecated" && !qualifiers?.[identifier.endTime],
    );
    const preferred = valid.filter(({ rank }) => rank === "preferred");
    return preferred.length ? preferred : valid;
  };
  const identities = values(current(identifier.musicBrainzArtist));
  if (identities.length !== 1 || identities[0] !== musicBrainzId) return null;
  const articles = (entity?.sitelinks ?? {}) as Record<string, { title: string }>;
  return { current, articles, modified: entity.modified };
}

/** The addresses of a Wikidata item, if the item states exactly this MusicBrainz artist. */
export function wikidataLinks(answer: unknown, musicBrainzId: string): ArtistLinkAddress[] {
  const current = wikidataArtist(answer, musicBrainzId)?.current;
  if (!current) return [];
  return addresses(
    Object.entries(addressStatements).flatMap(([property, address]) =>
      values(current(property).filter((item) => !copiesMusicBrainz(item))).map(address),
    ),
  );
}

/** The Commons file and the Wikipedia articles of a Wikidata item, or null under the same condition. */
export function wikidataMedia(answer: unknown, musicBrainzId: string) {
  const artist = wikidataArtist(answer, musicBrainzId);
  if (!artist) return null;
  return {
    modifiedAt: new Date(z.iso.datetime().parse(artist.modified)),
    picture: values(artist.current("P18"))[0] ?? null,
    article: (language: Language) => artist.articles[`${language}wiki`]?.title ?? null,
  };
}

/** The rule: both sources name the address, and they agree on no other address of this kind. */
export function agreedAddresses(musicBrainz: ArtistLinkAddress[], wikidata: ArtistLinkAddress[]) {
  const named = new Set(wikidata.map(comparable));
  const agreed = musicBrainz.filter((address) => named.has(comparable(address)));
  return agreed.filter(({ kind }) => agreed.filter((other) => other.kind === kind).length === 1);
}
