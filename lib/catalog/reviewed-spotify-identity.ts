import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { verifiedSpotifyArtistId } from "../artist-spotify-identity.ts";
import { CanonicalReviewConflict, invalidValues } from "../admin-request-error.ts";
import { artistAliasIndex } from "./artist-aliases.ts";
import { boundedEnrichmentEvidence } from "./artist-enrichment-state.ts";
import { spotifyArtistFetcher } from "./artist-spotify-stats.ts";
import {
  spotifyIdentityField,
  writeCanonicalSpotifyIdentity,
} from "./spotify-identity-publication.ts";

const dayMs = 86_400_000;
const sourceMaxAgeMs = 7 * dayMs;
const spotifyId = z.string().regex(/^[A-Za-z0-9]{22}$/);
const recordId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const observedAt = z.iso.datetime().transform((value) => new Date(value).toISOString());
const boundedText = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((value) => !/[\p{Cc}]/u.test(value));
const artistName = boundedText(160);
const canonicalSpotifyUrl = (id: string) => `https://open.spotify.com/artist/${id}`;

const publicUrl = z
  .string()
  .max(512)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.href === value &&
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.port &&
        !url.hash &&
        /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(url.hostname)
      );
    } catch {
      return false;
    }
  });

const proposalSchema = z.strictObject({
  version: z.literal(1),
  artistId: recordId,
  spotifyId,
  festivalCard: z.strictObject({
    sourceId: recordId,
    editionId: recordId,
    url: publicUrl,
    contentSha256: digest,
    observedAt,
    billingText: artistName,
    linkedUrl: publicUrl,
  }),
  firstParty: z.strictObject({
    kind: z.enum(["artistWebsite", "artistLinktree", "festivalCardYouTube"]),
    url: publicUrl,
    spotifyUrl: publicUrl,
    contentSha256: digest,
    observedAt,
    locator: boundedText(200),
  }),
});

const providerArtistSchema = z.object({
  id: spotifyId,
  type: z.literal("artist"),
  name: artistName,
});
const evidenceSchema = proposalSchema.extend({
  provider: z.strictObject({ ...providerArtistSchema.shape, observedAt }),
});

export type ReviewedSpotifyIdentityProposal = z.output<typeof proposalSchema>;
export type ReviewedSpotifyIdentityEvidence = z.output<typeof evidenceSchema>;

function assertFirstPartyScope({
  festivalCard,
  firstParty,
  spotifyId,
}: ReviewedSpotifyIdentityProposal) {
  const source = new URL(festivalCard.url);
  const linked = new URL(firstParty.url);
  const invalid = () => {
    throw invalidValues("Invalid reviewed Spotify first-party evidence");
  };
  if (
    source.search ||
    source.origin === linked.origin ||
    festivalCard.linkedUrl !== firstParty.url ||
    firstParty.spotifyUrl !== canonicalSpotifyUrl(spotifyId) ||
    firstParty.observedAt < festivalCard.observedAt
  )
    invalid();

  if (firstParty.kind === "festivalCardYouTube") {
    if (
      linked.origin !== "https://www.youtube.com" ||
      linked.pathname !== "/watch" ||
      !/^\?v=[A-Za-z0-9_-]{11}$/.test(linked.search) ||
      firstParty.locator !== "videoDetails.shortDescription"
    )
      invalid();
  } else if (firstParty.kind === "artistLinktree") {
    if (
      linked.origin !== "https://linktr.ee" ||
      !/^\/[A-Za-z0-9._-]{1,64}\/?$/.test(linked.pathname) ||
      linked.search ||
      !/^props\.pageProps\.account\.socialLinks\.(?:0|[1-9][0-9]?)\.url$/.test(firstParty.locator)
    )
      invalid();
  } else if (
    linked.search ||
    /(?:^|\.)(?:spotify\.com|youtube\.com|youtu\.be|linktr\.ee)$/.test(linked.hostname)
  ) {
    invalid();
  }
}

function assertRecent(observation: string, now: Date, maxAgeMs: number) {
  const age = now.getTime() - Date.parse(observation);
  if (!Number.isFinite(age) || age < 0 || age > maxAgeMs)
    throw invalidValues("Reviewed Spotify identity evidence is stale or in the future");
}

export function parseReviewedSpotifyIdentityProposal(raw: unknown, now = new Date()) {
  const parsed = proposalSchema.safeParse(raw);
  if (!parsed.success) throw invalidValues("Invalid reviewed Spotify identity proposal");
  assertFirstPartyScope(parsed.data);
  assertRecent(parsed.data.festivalCard.observedAt, now, sourceMaxAgeMs);
  assertRecent(parsed.data.firstParty.observedAt, now, sourceMaxAgeMs);
  return parsed.data;
}

export function parseReviewedSpotifyIdentityEvidence(raw: unknown) {
  const parsed = evidenceSchema.safeParse(raw);
  if (!parsed.success) throw invalidValues("Invalid reviewed Spotify identity evidence");
  const proof = parsed.data;
  assertFirstPartyScope(proof);
  if (
    proof.provider.id !== proof.spotifyId ||
    proof.provider.observedAt < proof.firstParty.observedAt
  )
    throw invalidValues("Spotify artist response does not match the reviewed identity");
  return proof;
}

export function assertFreshReviewedSpotifyIdentityEvidence(
  proof: ReviewedSpotifyIdentityEvidence,
  now = new Date(),
) {
  assertRecent(proof.festivalCard.observedAt, now, sourceMaxAgeMs);
  assertRecent(proof.firstParty.observedAt, now, sourceMaxAgeMs);
  assertRecent(proof.provider.observedAt, now, dayMs);
}

/** Source observations are administrator attestations; only the fixed Spotify lookup uses network. */
export async function prepareReviewedSpotifyIdentityEvidence(
  raw: unknown,
  options: { fetchArtist?: (id: string) => Promise<unknown>; now?: () => Date } = {},
) {
  const now = options.now ?? (() => new Date());
  const proposal = parseReviewedSpotifyIdentityProposal(raw, now());
  const fetchArtist = options.fetchArtist ?? spotifyArtistFetcher();
  let observed: unknown;
  try {
    observed = await fetchArtist(proposal.spotifyId);
  } catch {
    throw new Error("Spotify artist verification unavailable");
  }
  const artist = providerArtistSchema.safeParse(observed);
  if (!artist.success)
    throw invalidValues("Spotify artist response does not match the reviewed identity");
  const checkedAt = now();
  const proof = parseReviewedSpotifyIdentityEvidence({
    ...proposal,
    provider: { ...artist.data, observedAt: checkedAt.toISOString() },
  });
  assertFreshReviewedSpotifyIdentityEvidence(proof, checkedAt);
  return proof;
}

export function reviewedSpotifyIdentityEvidenceSha256(proof: ReviewedSpotifyIdentityEvidence) {
  return boundedEnrichmentEvidence(proof);
}

function approvedSpotifyUrls(id: string) {
  const url = canonicalSpotifyUrl(id);
  return [url, `${url}/`];
}

export async function readReviewedSpotifyIdentityBaseline(
  tx: Prisma.TransactionClient,
  artistId: string,
  proof: ReviewedSpotifyIdentityEvidence,
) {
  const { festivalCard } = proof;
  if (artistId !== proof.artistId) throw new CanonicalReviewConflict("The reviewed artist changed");
  const artist = await tx.artist.findUnique({
    where: { id: artistId },
    select: {
      id: true,
      slug: true,
      name: true,
      aliases: true,
      identityState: true,
      identities: {
        orderBy: { provider: "asc" },
        select: { id: true, provider: true, externalId: true, position: true },
      },
      links: {
        orderBy: { id: "asc" },
        select: { id: true, url: true, label: true, source: true, verified: true, position: true },
      },
      provenance: {
        where: { field: spotifyIdentityField },
        orderBy: [{ checkedAt: "desc" }, { id: "asc" }],
        take: 1,
        select: { id: true, checkedAt: true, source: true, url: true, position: true },
      },
    },
  });
  if (!artist || artist.identityState === "AMBIGUOUS")
    throw new CanonicalReviewConflict("The reviewed canonical artist is no longer unambiguous");
  const source = await tx.festivalSource.findUnique({
    where: { id: festivalCard.sourceId },
    select: {
      id: true,
      url: true,
      editionId: true,
      editionYear: true,
      festivalId: true,
      enabled: true,
      fetchUrl: true,
      deprecatedAt: true,
      edition: { select: { festivalId: true, recordState: true, year: true } },
    },
  });
  if (
    !source?.enabled ||
    !source.festivalId ||
    source.deprecatedAt ||
    source.url !== festivalCard.url ||
    (source.fetchUrl && source.fetchUrl !== festivalCard.url) ||
    source.editionId !== festivalCard.editionId ||
    source.edition?.festivalId !== source.festivalId ||
    source.edition.recordState !== "CURRENT" ||
    source.edition.year !== source.editionYear
  )
    throw new CanonicalReviewConflict("The reviewed festival source or edition changed");
  const appearance = await tx.lineupEntry.findUnique({
    where: { editionId_artistId: { editionId: festivalCard.editionId, artistId } },
    select: { id: true, billing: true, status: true, position: true },
  });
  if (appearance?.status !== "ANNOUNCED")
    throw new CanonicalReviewConflict("The artist is no longer announced for the reviewed edition");

  const registry = await tx.artist.findMany({
    take: 10_001,
    select: { id: true, slug: true, name: true, aliases: true },
  });
  if (registry.length > 10_000) throw new Error("Canonical artist registry exceeds review bound");
  const owners = artistAliasIndex(registry);
  if (
    [festivalCard.billingText, proof.provider.name].some((name) => {
      const matches = owners(name);
      return matches.length !== 1 || matches[0].id !== artistId;
    })
  )
    throw new CanonicalReviewConflict("The reviewed artist name or alias has a different owner");

  const urls = approvedSpotifyUrls(proof.spotifyId);
  const spotifyLinks = artist.links.filter(
    ({ source, url }) => source === "spotify" || url.startsWith("https://open.spotify.com/artist/"),
  );
  const identity = artist.identities.find(({ provider }) => provider === "spotify");
  const owner = await tx.artistIdentity.findUnique({
    where: { provider_externalId: { provider: "spotify", externalId: proof.spotifyId } },
    select: { artistId: true },
  });
  const otherLink = await tx.artistLink.findFirst({
    where: { artistId: { not: artistId }, url: { in: urls }, verified: true },
    select: { id: true },
  });
  if (
    (owner && owner.artistId !== artistId) ||
    otherLink ||
    (identity && identity.externalId !== proof.spotifyId) ||
    spotifyLinks.some(
      ({ source, url, label }) =>
        !urls.includes(url) || (source !== "spotify" && label !== "Spotify"),
    ) ||
    spotifyLinks.length > 1
  )
    throw new CanonicalReviewConflict(
      "The reviewed Spotify identity conflicts with an existing owner or link",
    );

  const [previousProof] = artist.provenance;
  return {
    artist: {
      id: artist.id,
      slug: artist.slug,
      name: artist.name,
      aliases: artist.aliases,
      identityState: artist.identityState,
      identities: artist.identities,
    },
    source: {
      id: source.id,
      url: source.url,
      editionId: source.editionId,
      editionYear: source.editionYear,
    },
    appearance,
    spotifyLinks,
    previousProof: previousProof
      ? { ...previousProof, checkedAt: previousProof.checkedAt.toISOString() }
      : null,
  };
}

/** The protected draft decision owns authorization and the successful audit in this transaction. */
export async function publishReviewedSpotifyIdentity(
  tx: Prisma.TransactionClient,
  input: {
    artistId: string;
    slug: string;
    before: unknown;
    proof: ReviewedSpotifyIdentityEvidence;
    now?: Date;
  },
) {
  const { artistId, slug, proof } = input;
  assertFreshReviewedSpotifyIdentityEvidence(proof, input.now);
  await tx.$queryRaw`SELECT id FROM "Artist" WHERE id = ${artistId} FOR UPDATE`;
  const baseline = await readReviewedSpotifyIdentityBaseline(tx, artistId, proof);
  if (baseline.artist.slug !== slug || !isDeepStrictEqual(baseline, input.before))
    throw new CanonicalReviewConflict("The reviewed Spotify identity baseline changed");
  const { artist, spotifyLinks, previousProof } = baseline;
  if (verifiedSpotifyArtistId({ ...artist, links: spotifyLinks }) === proof.spotifyId)
    return "unchanged";
  if (previousProof && previousProof.checkedAt >= proof.firstParty.observedAt)
    throw new CanonicalReviewConflict("A newer first-party Spotify observation is required");

  const lastLink = await tx.artistLink.findFirst({
    where: { artistId },
    orderBy: { position: "desc" },
    select: { position: true },
  });
  await writeCanonicalSpotifyIdentity(tx, {
    artistId,
    spotifyId: proof.spotifyId,
    url: spotifyLinks[0]?.url ?? canonicalSpotifyUrl(proof.spotifyId),
    hasIdentity: artist.identities.some(({ provider }) => provider === "spotify"),
    identityPosition: 1 + Math.max(-1, ...artist.identities.map(({ position }) => position)),
    linkPosition: (lastLink?.position ?? -1) + 1,
    provenance: {
      source: "official",
      url: proof.firstParty.url,
      checkedAt: new Date(proof.firstParty.observedAt),
      position: (previousProof?.position ?? -1) + 1,
    },
  });
  return "published";
}
