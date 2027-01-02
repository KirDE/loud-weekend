import { verifiedSetlistMbid } from "./recent-setlists.ts";
import type { DatabaseReader } from "../database.ts";
import { listValues } from "../database-values.ts";
import { verifiedSpotifyArtistId } from "../artist-spotify-identity.ts";
import {
  requireTrackPolicyMigration,
  spotifyRepertoiresForArtists,
  spotifyTrackPoliciesForArtists,
  type RepertoireEdition,
} from "./spotify-repertoire.ts";
import { deduplicateArtists, type SelectionArtist } from "../selection-playlist.ts";

type IdentityRow = {
  id: string;
  slug: string;
  name: string;
  aliases: string[];
  identityState: string;
  identities: { provider: string; externalId: string }[];
  links: { source: string; url: string; verified: boolean }[];
};
const key = (value: string) => value.normalize("NFKC").trim().toLocaleLowerCase("en");
export function matchSelectionArtists(rows: IdentityRow[], names: string[]) {
  return names.map((requestedName) => {
    const matches = rows.filter((row) =>
      [row.name, ...row.aliases].some((name) => key(name) === key(requestedName)),
    );
    return { requestedName, artist: matches.length === 1 ? matches[0] : null };
  });
}
/** No fuzzy provider search: ambiguity stays unresolved and binding validation is shared. */
export async function selectionArtists(
  reader: Pick<DatabaseReader, "orm">,
  input: string[] | { slugs: string[] },
  edition?: RepertoireEdition,
): Promise<SelectionArtist[]> {
  await requireTrackPolicyMigration(reader);
  const slugs = Array.isArray(input) ? null : [...new Set(input.slugs)];
  const { Artist } = reader.orm.public;
  const stored = await (slugs ? Artist.where((artist) => artist.slug.in(slugs)) : Artist)
    .select("id", "slug", "name", "aliases", "identityState")
    .include("identities", (identity) => identity.select("provider", "externalId"))
    .include("links", (link) => link.select("source", "url", "verified"))
    .all();
  const rows = stored.map((artist) => ({ ...artist, aliases: listValues(artist.aliases) }));
  const rowsBySlug = new Map(rows.map((row) => [row.slug, row]));
  const matches = Array.isArray(input)
    ? matchSelectionArtists(rows, deduplicateArtists(input))
    : [...new Set(input.slugs)].map((slug) => ({
        requestedName: slug,
        artist: rowsBySlug.get(slug) ?? null,
      }));
  const matched = [
    ...new Map(
      matches.flatMap((m) => (m.artist ? [[m.artist.id, m.artist] as const] : [])),
    ).values(),
  ];
  const profiles = await spotifyRepertoiresForArtists(reader, matched, edition);
  const policies = await spotifyTrackPoliciesForArtists(reader, matched, edition);
  return matches.map(({ requestedName, artist }) => ({
    requestedName,
    name: artist?.name ?? requestedName,
    slug: artist?.slug ?? null,
    catalogueId: artist?.id ?? null,
    setlistMbid: artist ? verifiedSetlistMbid(artist) : null,
    acceptedPrimaryNames:
      artist && Array.isArray(input)
        ? matchSelectionArtists(rows, [artist.name, ...artist.aliases])
            .filter((m) => m.artist?.id === artist.id)
            .map((m) => m.requestedName)
        : [],
    spotifyId: artist ? verifiedSpotifyArtistId(artist) : null,
    ...(artist && Object.hasOwn(policies, artist.slug)
      ? { trackPolicy: policies[artist.slug] }
      : {}),
    ...(artist && Object.hasOwn(profiles, artist.slug)
      ? { repertoire: profiles[artist.slug] }
      : {}),
  }));
}

/** Same canonical/verified identity boundary for both festival discovery entrypoints. */
export async function festivalSpotifyArtists(
  reader: Pick<DatabaseReader, "orm">,
  names: string[],
  edition?: RepertoireEdition,
) {
  const artists = await selectionArtists(reader, names, edition);
  return {
    aliases: Object.fromEntries(
      artists
        .filter((a) => a.slug)
        .map((a) => [
          a.requestedName,
          a.acceptedPrimaryNames?.some((name) => key(name) === key(a.name))
            ? a.name
            : a.requestedName,
        ]),
    ),
    acceptedPrimaryNames: Object.fromEntries(
      artists.filter((a) => a.slug).map((a) => [a.requestedName, a.acceptedPrimaryNames ?? []]),
    ),
    spotifyArtistIds: Object.fromEntries(
      artists.filter((a) => a.spotifyId).map((a) => [a.requestedName, a.spotifyId]),
    ),
    setlistMbids: Object.fromEntries(
      artists.filter((a) => a.setlistMbid).map((a) => [a.requestedName, a.setlistMbid]),
    ),
    spotifyTrackPolicies: Object.fromEntries(
      artists.filter((a) => a.trackPolicy).map((a) => [a.requestedName, a.trackPolicy]),
    ),
    spotifyRepertoireProfiles: Object.fromEntries(
      artists.filter((a) => a.repertoire).map((a) => [a.requestedName, a.repertoire]),
    ),
  };
}
