import { createHash } from "node:crypto";
import type { Database } from "../database.ts";
import {
  repertoireBindingKey,
  type RepertoireEdition,
  repertoireEditionSchema,
  repertoireScopeKey,
  REPERTOIRE_PROFILE_PREFIX,
  spotifyRepertoireSchema,
} from "./spotify-repertoire.ts";

/** The command line of scripts/configure-spotify-repertoire.ts. */
export function repertoireOptions(args: string[]) {
  const options = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!["--apply", "--festival", "--year"].includes(arg) || options.has(arg))
      throw new Error("Unknown or duplicate repertoire option");
    if (arg === "--apply") options.set(arg, true);
    else {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error("Repertoire option requires a value");
      options.set(arg, value);
    }
  }
  const scoped = options.has("--festival") || options.has("--year");
  const edition = scoped
    ? repertoireEditionSchema.parse({
        festivalSlug: options.get("--festival"),
        editionYear: Number(options.get("--year")),
      })
    : undefined;
  return { edition, apply: options.has("--apply") };
}

/** Binds a reviewed profile to its artists. It changes no identity, playlist plan or provider. */
export async function configureSpotifyRepertoire(
  database: Database,
  input: unknown,
  { edition, apply = false }: { edition?: RepertoireEdition; apply?: boolean } = {},
) {
  const profile = spotifyRepertoireSchema.parse(input);
  const profileKey = REPERTOIRE_PROFILE_PREFIX + profile.key;
  const hash = createHash("sha256").update(JSON.stringify(profile)).digest("hex");
  return database.transaction(
    async (tx) => {
      const { Artist, FestivalEdition, OperationalState } = tx.orm.public;
      const artists = await Artist.where((artist) => artist.slug.in(profile.artistSlugs))
        .select("id", "slug", "name")
        .all();
      if (artists.length !== profile.artistSlugs.length)
        throw new Error("All repertoire acts must already exist");
      if (edition) {
        const row = await FestivalEdition.where({
          year: edition.editionYear,
          recordState: "CURRENT",
        })
          .where((current) => current.festival.some({ slug: edition.festivalSlug }))
          .include("lineup", (entry) => entry.where({ status: "ANNOUNCED" }).select("artistId"))
          .first();
        if (!row || artists.some((a) => !row.lineup.some((entry) => entry.artistId === a.id)))
          throw new Error("Scoped repertoire requires announced acts in the current edition");
      }
      const existing = await OperationalState.where({ key: profileKey }).first();
      if (
        existing &&
        JSON.stringify(spotifyRepertoireSchema.parse(existing.payload)) !== JSON.stringify(profile)
      )
        throw new Error(
          "Existing profile differs; create a reviewed revision, do not overwrite in place",
        );
      for (const artist of artists) {
        const key = repertoireBindingKey(artist.slug, edition);
        const binding = await OperationalState.where({ key }).first();
        if (
          binding &&
          JSON.stringify(binding.payload) !== JSON.stringify({ profileKey: profile.key })
        )
          throw new Error("Artist already has a different repertoire binding");
      }
      if (apply) {
        const bindings = artists.map((artist) => ({
          key: repertoireBindingKey(artist.slug, edition),
          payload: { profileKey: profile.key },
        }));
        const auditKey = edition
          ? "spotify-repertoire-edition-audit:" + repertoireScopeKey(edition) + profile.key
          : "spotify-repertoire-audit:" + profile.key;
        const audit = {
          schemaVersion: 1,
          profileKey,
          profileHash: hash,
          artistSlugs: profile.artistSlugs,
          sourceUrls: profile.sourceUrls,
          ...(edition ? { edition } : {}),
          configuredAt: new Date().toISOString(),
          providerWrites: 0,
        };
        // A repeated configuration keeps what is stored.
        await OperationalState.createAndCount(
          [{ key: profileKey, payload: profile }, ...bindings, { key: auditKey, payload: audit }],
          { onConflict: "skip" },
        );
      }
      return {
        profileKey,
        hash,
        artists,
        apply,
        ...(edition ? { edition } : {}),
        existing: Boolean(existing),
        providerWrites: 0,
      };
    },
    { isolationLevel: "Serializable" },
  );
}
