import { z } from "zod";
import type { DatabaseReader } from "../database.ts";
import {
  readReviewedEdition,
  reviewedEditionShape,
  reviewedRowChange,
} from "./reviewed-edition.ts";

export const saleStartObservation = z.strictObject({
  ...reviewedEditionShape,
  facts: z.tuple([
    z.strictObject({
      opensOn: z.iso.date(),
      opensAt: z
        .string()
        .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
        .optional(),
    }),
  ]),
});

export type SaleStartObservation = z.infer<typeof saleStartObservation>;

export const saleStartRow = (record: SaleStartObservation) => {
  const { editionId, editionYear, city, countryCode, organizerHost, sourceUrl } = record;
  const [{ opensOn, opensAt = null }] = record.facts;
  return {
    editionId,
    editionYear,
    city,
    countryCode,
    organizerHost,
    sourceUrl,
    opensOn,
    opensAt,
    checkedOn: record.checkedOn,
  };
};

export async function publishSaleStartObservation(
  tx: DatabaseReader,
  record: SaleStartObservation,
) {
  await readReviewedEdition(tx, record);
  const reviewed = saleStartRow(record);
  const { EditionSaleStart } = tx.orm.public;
  const stored = await EditionSaleStart.where({ editionId: record.editionId }).first();
  const change = reviewedRowChange(stored ?? undefined, reviewed);
  if (change)
    await EditionSaleStart.upsert({
      create: reviewed,
      update: reviewed,
      conflictOn: ["editionId"],
    });
  return change === "guidance";
}
