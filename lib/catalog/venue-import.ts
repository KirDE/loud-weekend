import type { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  readReviewedEdition,
  reviewedEditionShape,
  reviewedRowChange,
} from "./reviewed-edition.ts";

export const venueObservation = z.strictObject({
  ...reviewedEditionShape,
  facts: z.tuple([
    z.strictObject({
      name: z.string().trim().min(1).max(200),
      // The public map and the database accept only this range.
      latitude: z.number().min(-85.051129).max(85.051129),
      longitude: z.number().min(-180).max(180),
    }),
  ]),
});

export type VenueObservation = z.infer<typeof venueObservation>;

export const venueRow = (record: VenueObservation) => {
  const { editionId, editionYear, city, countryCode, organizerHost, sourceUrl } = record;
  return {
    editionId,
    editionYear,
    city,
    countryCode,
    organizerHost,
    sourceUrl,
    ...record.facts[0],
    checkedOn: new Date(record.checkedOn + "T00:00:00Z"),
  };
};

export async function publishVenueObservation(
  tx: Prisma.TransactionClient,
  record: VenueObservation,
) {
  await readReviewedEdition(tx, record);
  const reviewed = venueRow(record);
  const where = { editionId: record.editionId };
  const stored = await tx.editionVenue.findUnique({ where });
  const change = reviewedRowChange(stored ?? undefined, reviewed);
  if (change) await tx.editionVenue.upsert({ where, create: reviewed, update: reviewed });
  return change === "guidance";
}
