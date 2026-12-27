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

export async function publishSaleStartObservation(
  tx: Prisma.TransactionClient,
  record: SaleStartObservation,
) {
  await readReviewedEdition(tx, record);
  const { editionId, editionYear, city, countryCode, organizerHost, sourceUrl } = record;
  const [{ opensOn, opensAt = null }] = record.facts;
  const day = (value: string) => new Date(value + "T00:00:00Z");
  const reviewed = {
    editionYear,
    city,
    countryCode,
    organizerHost,
    sourceUrl,
    opensOn: day(opensOn),
    opensAt,
    checkedOn: day(record.checkedOn),
  };
  const where = { editionId };
  const stored = await tx.editionSaleStart.findUnique({ where });
  const change = reviewedRowChange(stored ?? undefined, reviewed);
  if (change)
    await tx.editionSaleStart.upsert({
      where,
      create: { editionId, ...reviewed },
      update: reviewed,
    });
  return change === "guidance";
}
