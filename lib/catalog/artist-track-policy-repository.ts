import { z } from "zod";
import type { Database } from "../database.ts";
import {
  TRACK_POLICY_MIGRATION_KEY,
  trackPolicyMigrationSchema,
  repertoireEditionSchema,
  spotifyTrackPolicySchema,
  trackPolicyKey,
} from "./spotify-repertoire.ts";

export const artistTrackPolicySubmission = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,199}$/),
    policy: spotifyTrackPolicySchema,
    edition: repertoireEditionSchema.optional(),
    actorLabel: z.string().trim().min(1).max(200),
    evidence: z.string().trim().min(1).max(10000),
    sourceUrls: z.array(z.string().url().startsWith("https://")).min(1).max(100),
  })
  .strict();

/** Audited immutable restrictions on an existing artist, not aliases or new identities. */
export async function publishArtistTrackPolicy(database: Database, input: unknown, apply = false) {
  const value = artistTrackPolicySubmission.parse(input);
  const key = trackPolicyKey(value.slug, value.edition);
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, Artist, FestivalEdition, OperationalState } = tx.orm.public;
      const artist = await Artist.where({ slug: value.slug }).select("id").first();
      if (!artist) throw new Error("Unknown artist slug");
      if (value.edition) {
        const { festivalSlug: slug, editionYear: year } = value.edition;
        const edition = await FestivalEdition.where({ year, recordState: "CURRENT" })
          .where((row) => row.festival.some({ slug }))
          .where((row) => row.lineup.some({ artistId: artist.id, status: "ANNOUNCED" }))
          .select("id")
          .first();
        if (!edition) throw new Error("Track policy requires announced artist in current edition");
      }
      const existing = await OperationalState.where({ key }).first();
      if (
        existing &&
        JSON.stringify(spotifyTrackPolicySchema.parse(existing.payload)) !==
          JSON.stringify(value.policy)
      )
        throw new Error("Policy conflict; reviewed revision required");
      if (apply && !existing) {
        await OperationalState.create({ key, payload: value.policy });
        await AdminAuditEntry.create({
          actorLabel: value.actorLabel,
          action: "artist.track-policy.publish",
          resourceKind: "ARTIST",
          resourceKey: value.slug,
          afterValue: value.policy,
          evidence: {
            verification: value.evidence,
            sourceUrls: value.sourceUrls,
            ...(value.edition ? { edition: value.edition } : {}),
          },
        });
      }
      return { key, existing: !!existing, applied: apply && !existing, providerWrites: 0 };
    },
    { isolationLevel: "Serializable" },
  );
}

const migrationSubmission = z
  .object({
    actorLabel: z.string().trim().min(1).max(200),
    evidence: z.string().trim().min(1).max(10000),
    sourceUrls: z.array(z.string().url().startsWith("https://")).min(1).max(100),
    requiredPolicies: z
      .array(
        z
          .object({
            key: z.string().regex(/^spotify-track-policy(?:-edition)?:[a-z0-9:-]+$/),
            policy: spotifyTrackPolicySchema,
          })
          .strict(),
      )
      .max(1000),
  })
  .strict();

/** Activate only after reviewed legacy dispositions; verifies referenced DB policies atomically. */
export async function activateArtistTrackPolicyMigration(
  database: Database,
  input: unknown,
  apply = false,
) {
  const value = migrationSubmission.parse(input);
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, OperationalState } = tx.orm.public;
      for (const required of value.requiredPolicies) {
        const row = await OperationalState.where({ key: required.key }).first();
        if (
          !row ||
          JSON.stringify(spotifyTrackPolicySchema.parse(row.payload)) !==
            JSON.stringify(required.policy)
        )
          throw new Error("Required migrated policy missing or conflicting");
      }
      const existing = await OperationalState.where({ key: TRACK_POLICY_MIGRATION_KEY }).first();
      if (existing) trackPolicyMigrationSchema.parse(existing.payload);
      if (apply && !existing) {
        const payload = { schemaVersion: 1, ready: true };
        await OperationalState.create({ key: TRACK_POLICY_MIGRATION_KEY, payload });
        await AdminAuditEntry.create({
          actorLabel: value.actorLabel,
          action: "artist.track-policy.migration.activate",
          resourceKind: "ARTIST",
          resourceKey: TRACK_POLICY_MIGRATION_KEY,
          afterValue: payload,
          evidence: {
            verification: value.evidence,
            sourceUrls: value.sourceUrls,
            requiredPolicies: value.requiredPolicies,
          },
        });
      }
      return { existing: !!existing, applied: apply && !existing, providerWrites: 0 };
    },
    { isolationLevel: "Serializable" },
  );
}
