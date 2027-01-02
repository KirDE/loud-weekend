import type { DatabaseReader } from "../../database.ts";
import { listValues } from "../../database-values.ts";
import { sha256Text } from "./capture.ts";

export async function readLinkedRecipeIdentities({ orm }: DatabaseReader, ids: string[]) {
  const artists = await orm.public.Artist.where({ identityState: "LINKED" })
    .where((artist) => artist.id.in(ids))
    .select("id", "slug", "name", "aliases")
    .include("identities", (identities) =>
      identities.orderBy((row) => row.provider.asc()).select("provider", "externalId"),
    )
    .all();
  return artists
    .map((artist) => ({ ...artist, aliases: listValues(artist.aliases) }))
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
export async function lockLinkedRecipeIdentities(tx: DatabaseReader, ids: string[]) {
  const { Artist, ArtistIdentity } = tx.orm.public;
  await Artist.where((row) => row.id.in(ids))
    .orderBy((row) => row.id.asc())
    .select("id")
    .forUpdate()
    .all();
  await ArtistIdentity.where((row) => row.artistId.in(ids))
    .orderBy((row) => row.id.asc())
    .select("id")
    .forShare()
    .all();
  return readLinkedRecipeIdentities(tx, ids);
}
