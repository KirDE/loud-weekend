import type { Database, DatabaseReader } from "../database.ts";

export const spotifyIdentityField = "spotifyIdentity";

/** Callers establish identity, ownership and applicable authorization in their transaction. */
export async function writeCanonicalSpotifyIdentity(
  tx: DatabaseReader,
  input: {
    artistId: string;
    spotifyId: string;
    url: string;
    hasIdentity: boolean;
    identityPosition: number;
    linkPosition: number;
    provenance: { source: string; url: string; checkedAt: Date; position?: number };
  },
) {
  const { artistId, spotifyId, url } = input;
  const { Artist, ArtistIdentity, ArtistLink, ArtistProvenance } = tx.orm.public;
  if (!input.hasIdentity)
    await ArtistIdentity.create({
      artistId,
      provider: "spotify",
      externalId: spotifyId,
      position: input.identityPosition,
    });
  await ArtistLink.upsert({
    create: {
      artistId,
      label: "Spotify",
      source: "spotify",
      url,
      verified: true,
      position: input.linkPosition,
    },
    update: { source: "spotify", verified: true },
    conflictOn: ["artistId", "url"],
  });
  await Artist.where({ id: artistId }).updateAll({ identityState: "LINKED" });
  await ArtistProvenance.create({ artistId, field: spotifyIdentityField, ...input.provenance });
}

const normalized = (value: unknown) =>
  typeof value === "string" ? value.normalize("NFKC").trim().toLowerCase() : "";
// A search result alone never establishes identity. Require the resolver's single
// cross-provider relation, exact names and a fresh Spotify artist observation.
export function spotifyResolution(evidence: any, name: string, observed?: any) {
  if (
    evidence?.status !== "linked" ||
    evidence.linked?.length !== 1 ||
    normalized(evidence.name) !== normalized(name)
  )
    return null;
  const { spotify, musicBrainz } = evidence.linked[0];
  if (
    !spotify ||
    !musicBrainz ||
    !/^[A-Za-z0-9]{22}$/.test(spotify.id ?? "") ||
    !/^[a-f0-9-]{36}$/i.test(musicBrainz.id ?? "") ||
    normalized(spotify.name) !== normalized(name) ||
    normalized(musicBrainz.name) !== normalized(name) ||
    spotify.url !== `https://open.spotify.com/artist/${spotify.id}` ||
    musicBrainz.url !== `https://musicbrainz.org/artist/${musicBrainz.id}` ||
    !musicBrainz.spotifyUrls?.includes(spotify.url)
  )
    return null;
  if (
    observed &&
    (observed.id !== spotify.id ||
      observed.type !== "artist" ||
      normalized(observed.name) !== normalized(name))
  )
    return null;
  return {
    spotifyId: spotify.id as string,
    musicBrainzId: musicBrainz.id as string,
    url: spotify.url as string,
    sourceUrl: musicBrainz.url as string,
  };
}

export async function publishSpotifyIdentity(
  database: Database,
  lease: { key: string; owner: string },
  slug: string,
  observed: unknown,
) {
  if (lease.key !== "artist-enrichment") throw new Error("Invalid enrichment lease key");
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, AdminChange, AdminResourceState, Artist, ArtistIdentity } =
        tx.orm.public;
      const holdsLease = async () => {
        const held = await tx.query(
          tx.raw.sql`SELECT key FROM "OperationalState" WHERE key = ${lease.key}
      AND "leaseOwner" = ${lease.owner} AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`
            .returnsRow({ key: "pg/text@1" })
            .build(),
        );
        if (held.length !== 1) throw new Error("Operational state lease lost");
      };
      await holdsLease();
      const state = await tx.orm.public.OperationalState.where({
        key: "artist-identities",
      }).first();
      const artist = await Artist.where({ slug }).include("identities").include("links").first();
      if (!artist || artist.identityState === "AMBIGUOUS") return "unverified";
      const evidence = (state?.payload as any)?.artists?.[artist.name];
      const proof = spotifyResolution(evidence, artist.name, observed);
      if (!proof) return "unverified";
      const existing = artist.identities.find((i) => i.provider === "spotify");
      const mb = artist.identities.find((i) => i.provider === "musicbrainz");
      if (
        (existing && existing.externalId !== proof.spotifyId) ||
        (mb && mb.externalId !== proof.musicBrainzId) ||
        artist.links.some((l) => l.source === "spotify" && l.verified && l.url !== proof.url)
      )
        return "conflict";
      if (
        existing &&
        artist.identityState === "LINKED" &&
        artist.links.some((l) => l.source === "spotify" && l.verified && l.url === proof.url)
      )
        return "unchanged";
      const resource = await AdminResourceState.where({
        resourceKind: "ARTIST",
        resourceKey: slug,
      }).first();
      const decisions = await AdminChange.where({ resourceKind: "ARTIST", resourceKey: slug })
        .where((change) => change.status.in(["PENDING", "APPROVED", "CONFLICT"]))
        .select("field")
        .all();
      const fields = new Set([
        ...Object.keys((resource?.values as object) ?? {}),
        ...decisions.map((d) => d.field),
      ]);
      if (
        ["identity", "identities", "identityState", "links", spotifyIdentityField].some((f) =>
          fields.has(f),
        )
      )
        return "conflict";
      const owner = await ArtistIdentity.where({
        provider: "spotify",
        externalId: proof.spotifyId,
      }).first();
      if (owner && owner.artistId !== artist.id) return "conflict";
      await writeCanonicalSpotifyIdentity(tx, {
        artistId: artist.id,
        spotifyId: proof.spotifyId,
        url: proof.url,
        hasIdentity: Boolean(existing),
        identityPosition: artist.identities.length,
        linkPosition: artist.links.length,
        provenance: {
          source: "musicbrainz",
          url: proof.sourceUrl,
          checkedAt: new Date(),
        },
      });
      await AdminAuditEntry.create({
        actorLabel: "automatic-spotify-identity",
        action: "ARTIST_SPOTIFY_IDENTITY_PUBLICATION",
        resourceKind: "ARTIST",
        resourceKey: slug,
        detail: {
          spotifyArtistId: proof.spotifyId,
          musicBrainzId: proof.musicBrainzId,
          sourceUrl: proof.sourceUrl,
        },
      });
      await holdsLease();
      return "published";
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}
