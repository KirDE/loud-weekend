import { z } from "zod";
import type { DatabaseReader, EnumValue } from "../database.ts";
import {
  readReviewedEdition,
  reviewedDescription,
  reviewedEditionShape,
  reviewedRowChange,
} from "./reviewed-edition.ts";

const arrivalKinds = [
  "venue",
  "station",
  "shuttle",
  "railShuttle",
  "parking",
  "camper",
] as const satisfies readonly EnumValue<"EditionArrivalKind">[];

export const arrivalObservation = z.strictObject({
  ...reviewedEditionShape,
  facts: z
    .array(z.strictObject({ kind: z.enum(arrivalKinds), description: reviewedDescription }))
    .min(1)
    .max(arrivalKinds.length),
});

export type ArrivalObservation = z.infer<typeof arrivalObservation>;

export const arrivalRows = (record: ArrivalObservation) =>
  record.facts.map(({ kind, description }) => ({
    editionId: record.editionId,
    kind,
    editionYear: record.editionYear,
    countryCode: record.countryCode,
    organizerHost: record.organizerHost,
    descriptionEn: description.en,
    descriptionDe: description.de,
    descriptionRu: description.ru,
    sourceUrl: record.sourceUrl,
    checkedOn: record.checkedOn,
  }));

export async function publishArrivalObservation(tx: DatabaseReader, record: ArrivalObservation) {
  if (new Set(record.facts.map((fact) => fact.kind)).size !== record.facts.length)
    throw new Error("Each arrival kind must appear once per import");
  await readReviewedEdition(tx, record);
  const { editionId } = record;
  const { EditionArrivalFact } = tx.orm.public;
  const stored = await EditionArrivalFact.where({ editionId }).all();
  let changed = false;
  for (const reviewed of arrivalRows(record)) {
    const { kind } = reviewed;
    const change = reviewedRowChange(
      stored.find((row) => row.kind === kind),
      reviewed,
    );
    if (!change) continue;
    changed ||= change === "guidance";
    await EditionArrivalFact.upsert({
      create: reviewed,
      update: reviewed,
      conflictOn: ["editionId", "kind"],
    });
  }
  return changed;
}
