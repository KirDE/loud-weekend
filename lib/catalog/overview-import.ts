import type { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  readReviewedEdition,
  reviewedDescription,
  reviewedEditionShape,
  reviewedRowChange,
} from "./reviewed-edition.ts";

export const overviewObservation = z.strictObject({
  ...reviewedEditionShape,
  facts: z.tuple([z.strictObject({ summary: reviewedDescription })]),
});

export type OverviewObservation = z.infer<typeof overviewObservation>;

export async function publishOverviewObservation(
  tx: Prisma.TransactionClient,
  record: OverviewObservation,
) {
  await readReviewedEdition(tx, record);
  const { editionId, city, countryCode, organizerHost, sourceUrl } = record;
  const { en, de, ru } = record.facts[0].summary;
  const reviewed = {
    city,
    countryCode,
    organizerHost,
    sourceUrls: [sourceUrl],
    summaryEn: en,
    summaryDe: de,
    summaryRu: ru,
    checkedOn: new Date(record.checkedOn + "T00:00:00Z"),
  };
  const where = { editionId };
  const stored = await tx.editionOverview.findUnique({ where });
  const change = reviewedRowChange(stored ?? undefined, reviewed);
  if (change)
    await tx.editionOverview.upsert({
      where,
      create: { editionId, ...reviewed },
      update: reviewed,
    });
  return change === "guidance";
}
