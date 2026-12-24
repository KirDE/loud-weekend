import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "./db.ts";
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
  return db.$transaction(async (tx) => {
    const lockKey = `${userId}:alert-batch`;
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const festivals = await tx.festival.count({ where: { slug: { in: festivalIds } } });
    const artists = await tx.artist.findMany({
      where: { slug: { in: artistSlugs }, identityState: "LINKED" },
      select: { id: true },
    });
    if (festivals !== festivalIds.length || artists.length !== artistSlugs.length) return false;
    // Insert first: rows that another request adds meanwhile then get this frequency as well.
    await tx.notificationPreference.createMany({
      data: festivalIds.flatMap((festivalId) =>
        batch.eventTypes.map((eventType) => ({
          userId,
          festivalId,
          eventType,
          channel,
          frequency,
        })),
      ),
      skipDuplicates: true,
    });
    await tx.notificationPreference.updateMany({
      where: {
        userId,
        channel,
        festivalId: { in: festivalIds },
        eventType: { in: batch.eventTypes },
      },
      data: { frequency, enabled: true },
    });
    const artistId = { in: artists.map(({ id }) => id) };
    await tx.artistWatch.createMany({
      data: artistId.in.map((id) => ({ userId, artistId: id, channel, frequency })),
      skipDuplicates: true,
    });
    await tx.artistWatch.updateMany({
      where: { userId, channel, artistId },
      data: { frequency, enabled: true },
    });
    return true;
  });
}

/** Turns off the alerts for single festivals and artists; alerts for all festivals stay on. */
export async function turnOffScopedAlerts(userId: string) {
  const [preferences, watches] = await db.$transaction([
    db.notificationPreference.updateMany({
      where: { userId, festivalId: { not: null }, enabled: true },
      data: { enabled: false },
    }),
    db.artistWatch.updateMany({ where: { userId, enabled: true }, data: { enabled: false } }),
  ]);
  return preferences.count + watches.count;
}
