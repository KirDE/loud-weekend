import { z } from "zod";
import type { DatabaseReader } from "../database.ts";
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

export const overviewRow = (record: OverviewObservation) => {
  const { editionId, city, countryCode, organizerHost, sourceUrl } = record;
  const { en, de, ru } = record.facts[0].summary;
  return {
    editionId,
    city,
    countryCode,
    organizerHost,
    sourceUrls: [sourceUrl],
    summaryEn: en,
    summaryDe: de,
    summaryRu: ru,
    checkedOn: record.checkedOn,
  };
};

export async function publishOverviewObservation(tx: DatabaseReader, record: OverviewObservation) {
  await readReviewedEdition(tx, record);
  const reviewed = overviewRow(record);
  const { EditionOverview } = tx.orm.public;
  const stored = await EditionOverview.where({ editionId: record.editionId }).first();
  const change = reviewedRowChange(stored ?? undefined, reviewed);
  if (change)
    await EditionOverview.upsert({
      create: reviewed,
      update: reviewed,
      conflictOn: ["editionId"],
    });
  return change === "guidance";
}
