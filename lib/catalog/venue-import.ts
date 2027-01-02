import { z } from "zod";
import type { DatabaseReader } from "../database.ts";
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
    checkedOn: record.checkedOn,
  };
};

export async function publishVenueObservation(tx: DatabaseReader, record: VenueObservation) {
  await readReviewedEdition(tx, record);
  const reviewed = venueRow(record);
  const { EditionVenue } = tx.orm.public;
  const stored = await EditionVenue.where({ editionId: record.editionId }).first();
  const change = reviewedRowChange(stored ?? undefined, reviewed);
  if (change)
    await EditionVenue.upsert({
      create: reviewed,
      update: reviewed,
      conflictOn: ["editionId"],
    });
  return change === "guidance";
}
