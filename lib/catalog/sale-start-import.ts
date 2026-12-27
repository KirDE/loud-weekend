import type { Prisma } from "@prisma/client";
import { z } from "zod";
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
    opensOn: new Date(opensOn + "T00:00:00Z"),
    opensAt,
    checkedOn: new Date(record.checkedOn + "T00:00:00Z"),
  };
};

export async function publishSaleStartObservation(
  tx: Prisma.TransactionClient,
  record: SaleStartObservation,
) {
  await readReviewedEdition(tx, record);
  const reviewed = saleStartRow(record);
  const where = { editionId: record.editionId };
  const stored = await tx.editionSaleStart.findUnique({ where });
  const change = reviewedRowChange(stored ?? undefined, reviewed);
  if (change) await tx.editionSaleStart.upsert({ where, create: reviewed, update: reviewed });
  return change === "guidance";
}
