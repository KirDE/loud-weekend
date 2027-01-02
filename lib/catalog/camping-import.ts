import { z } from "zod";
import type { DatabaseReader } from "../database.ts";
import { campingDescriptionFields } from "../camping-fields.ts";
import {
  readReviewedEdition,
  reviewedDescription,
  reviewedEditionShape,
  reviewedRowChange,
} from "./reviewed-edition.ts";

export const campingObservation = z.strictObject({
  ...reviewedEditionShape,
  facts: z
    .array(
      z.union([
        z.strictObject({ field: z.literal("arrival"), earliestDate: z.iso.date() }),
        z.strictObject({
          field: z.enum(campingDescriptionFields),
          description: reviewedDescription,
        }),
      ]),
    )
    .min(1)
    .max(campingDescriptionFields.length + 1),
});

export type CampingObservation = z.infer<typeof campingObservation>;

export const campingRows = (record: CampingObservation) =>
  record.facts.map((fact) => {
    const description = fact.field === "arrival" ? undefined : fact.description;
    return {
      editionId: record.editionId,
      field: fact.field,
      editionYear: record.editionYear,
      city: record.city,
      countryCode: record.countryCode,
      organizerHost: record.organizerHost,
      sourceUrl: record.sourceUrl,
      earliestDate: fact.field === "arrival" ? fact.earliestDate : null,
      descriptionEn: description?.en ?? null,
      descriptionDe: description?.de ?? null,
      descriptionRu: description?.ru ?? null,
      checkedOn: record.checkedOn,
    };
  });

export async function publishCampingObservation(tx: DatabaseReader, record: CampingObservation) {
  if (new Set(record.facts.map((fact) => fact.field)).size !== record.facts.length)
    throw new Error("Each camping field must appear once per import");

  const edition = await readReviewedEdition(tx, record);
  const { editionId } = record;
  const { EditionCampingFact } = tx.orm.public;
  const stored = await EditionCampingFact.where({ editionId }).all();
  let changed = false;
  for (const reviewed of campingRows(record)) {
    const { field, earliestDate } = reviewed;
    if (earliestDate && edition.endDate && earliestDate > edition.endDate)
      throw new Error("Camping arrival cannot be after the end of the reviewed edition");
    const change = reviewedRowChange(
      stored.find((row) => row.field === field),
      reviewed,
    );
    if (!change) continue;
    changed ||= change === "guidance";
    await EditionCampingFact.upsert({
      create: reviewed,
      update: reviewed,
      conflictOn: ["editionId", "field"],
    });
  }
  return changed;
}
