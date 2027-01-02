import { and } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { database, lockInTransaction } from "./database.ts";
import { channels, eventTypes, frequencies } from "./notifications.ts";
import { batchSize, maxBatchAlerts } from "./saved-alerts.ts";

// The largest valid batch names 1000 festivals and 1000 artists. A slug takes 200 characters, two quotes and a comma.
export const maxBatchBytes = 2 * maxBatchAlerts * 203 + 512;

const slugs = z
  .array(z.string().regex(/^[a-z0-9-]{1,200}$/))
  .max(maxBatchAlerts)
  .transform((values) => [...new Set(values)]);

export const alertBatch = z
  .object({
    festivalIds: slugs,
    eventTypes: z.array(z.enum(eventTypes)).max(eventTypes.length),
    artistSlugs: slugs,
    channel: z.enum(channels),
    frequency: z.enum(frequencies),
  })
  .refine((batch) => batchSize(batch) >= 1 && batchSize(batch) <= maxBatchAlerts);

/** Saves every alert of the batch, or none if a festival is unknown or an artist is not verified. */
export async function saveAlertBatch(userId: string, batch: z.infer<typeof alertBatch>) {
  const { festivalIds, artistSlugs, channel, frequency } = batch;
  return database.transaction(async (tx) => {
    const { Artist, ArtistWatch, Festival, NotificationPreference } = tx.orm.public;
    await lockInTransaction(tx, `${userId}:alert-batch`);
    const { festivals } = await Festival.where((row) => row.slug.in(festivalIds)).aggregate(
      (count) => ({ festivals: count.count() }),
    );
    const artists = await Artist.where({ identityState: "LINKED" })
      .where((row) => row.slug.in(artistSlugs))
      .select("id")
      .all();
    if (festivals !== festivalIds.length || artists.length !== artistSlugs.length) return false;
    // Insert first: rows that another request adds meanwhile then get this frequency as well.
    await NotificationPreference.createAndCount(
      festivalIds.flatMap((festivalId) =>
        batch.eventTypes.map((eventType) => ({
          userId,
          festivalId,
          eventType,
          channel,
          frequency,
        })),
      ),
      { onConflict: "skip" },
    );
    await NotificationPreference.where({ userId, channel })
      .where((row) => and(row.festivalId.in(festivalIds), row.eventType.in(batch.eventTypes)))
      .updateAndCount({ frequency, enabled: true });
    const artistIds = artists.map(({ id }) => id);
    await ArtistWatch.createAndCount(
      artistIds.map((artistId) => ({ userId, artistId, channel, frequency })),
      { onConflict: "skip" },
    );
    await ArtistWatch.where({ userId, channel })
      .where((row) => row.artistId.in(artistIds))
      .updateAndCount({ frequency, enabled: true });
    return true;
  });
}

/** Turns off the alerts for single festivals and artists; alerts for all festivals stay on. */
export async function turnOffScopedAlerts(userId: string) {
  return database.transaction(async ({ orm }) => {
    const { ArtistWatch, NotificationPreference } = orm.public;
    const preferences = await NotificationPreference.where({ userId, enabled: true })
      .where((row) => row.festivalId.isNotNull())
      .updateAndCount({ enabled: false });
    const watches = await ArtistWatch.where({ userId, enabled: true }).updateAndCount({
      enabled: false,
    });
    return preferences + watches;
  });
}
