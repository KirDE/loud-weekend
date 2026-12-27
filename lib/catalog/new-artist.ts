import { isDeepStrictEqual } from "node:util";
import { ArtistIdentityState, Prisma, type PrismaClient } from "@prisma/client";
import { artistAliasIndex } from "./artist-aliases.ts";
import { nearArtistIndex } from "./artist-near-names.ts";
import { artistSlug } from "./artist-slug.ts";

export function createArtist(
  db: PrismaClient | Prisma.TransactionClient,
  { slug, name, observedAt }: { slug: string; name: string; observedAt: Date },
) {
  const checkedAt = observedAt.toISOString().slice(0, 10);
  return db.artist.create({
    data: {
      slug,
      name,
      aliases: [],
      genres: [],
      identityState: ArtistIdentityState.UNRESOLVED,
      topTracks: [],
      recentSetlists: [],
      freshness: {
        profile: { checkedAt, cadenceDays: 90, refreshAfter: checkedAt },
        music: { checkedAt, cadenceDays: 14, refreshAfter: checkedAt },
        setlists: { checkedAt, cadenceDays: 7, refreshAfter: checkedAt },
      },
    },
  });
}

/**
 * An address that led to another act before a join still leads there. A new act gets the next free one.
 * The caller passes all living artists, because it has read them for the comparison of names.
 */
export async function freeArtistSlug(
  db: PrismaClient | Prisma.TransactionClient,
  address: string,
  artists: readonly { slug: string }[],
) {
  const former = await db.formerArtist.findMany({
    where: { slug: { startsWith: address } },
    select: { slug: true },
  });
  const taken = new Set([...artists, ...former].map((artist) => artist.slug));
  let slug = address;
  for (let number = 2; taken.has(slug); number++) slug = `${address}-${number}`;
  return slug;
}

/** Give a reviewed name its own artist although it nearly matches others. Every one of them must be named. */
export async function addSeparateArtist(
  db: PrismaClient,
  {
    name,
    separateFrom,
    actorLabel,
    evidence,
  }: { name: string; separateFrom: string[]; actorLabel: string; evidence: string },
) {
  if (!actorLabel.trim() || !evidence.trim())
    throw new Error("Artist actor and verification evidence required");
  const address = artistSlug(name);
  if (!address || name !== name.trim() || name.length > 200 || /\p{Cc}/u.test(name))
    throw new Error("Invalid artist name");
  return db.$transaction(
    async (tx) => {
      const artists = await tx.artist.findMany({
        select: { id: true, slug: true, name: true, aliases: true },
      });
      const [owner] = artistAliasIndex(artists, { orthography: true })(name);
      if (owner) throw new Error(`The name already belongs to ${owner.slug}`);
      const near = nearArtistIndex(artists)(name).map((artist) => artist.slug);
      if (!isDeepStrictEqual(new Set(near), new Set(separateFrom)))
        throw new Error(`Near matches to confirm for "${name}": ${near.join(", ") || "none"}`);
      const slug = await freeArtistSlug(tx, address, artists);
      const artist = await createArtist(tx, { slug, name, observedAt: new Date() });
      await tx.adminAuditEntry.create({
        data: {
          actorLabel,
          action: "artist.separate.add",
          resourceKind: "ARTIST",
          resourceKey: slug,
          afterValue: name,
          evidence: { verification: evidence, separateFrom: near },
        },
      });
      return { id: artist.id, slug, name, separateFrom: near };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
