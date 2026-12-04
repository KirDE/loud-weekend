import { Prisma } from "@prisma/client";
import { sha256Text } from "./capture.ts";

export async function readLinkedRecipeIdentities(tx: Prisma.TransactionClient, ids: string[]) {
  const artists = await tx.artist.findMany({
    where: { id: { in: ids }, identityState: "LINKED" },
    select: {
      id: true,
      slug: true,
      name: true,
      aliases: true,
      identities: {
        orderBy: { provider: "asc" },
        select: { provider: true, externalId: true },
      },
    },
  });
  return artists
    .filter(({ identities }) => identities.length > 0)
    .map((artist) => ({
      id: artist.id,
      slug: artist.slug,
      name: artist.name,
      aliases: artist.aliases,
      identitySha256: sha256Text(
        JSON.stringify([
          artist.id,
          artist.slug,
          artist.name,
          artist.aliases,
          artist.identities.map(({ provider, externalId }) => [provider, externalId]),
        ]),
      ),
    }));
}

/** Protect selected identity metadata in the same transaction as the roster fence. */
export async function lockLinkedRecipeIdentities(tx: Prisma.TransactionClient, ids: string[]) {
  await tx.$queryRaw`
    SELECT id FROM "Artist" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE
  `;
  await tx.$queryRaw`
    SELECT id FROM "ArtistIdentity" WHERE "artistId" IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE
  `;
  return readLinkedRecipeIdentities(tx, ids);
}
