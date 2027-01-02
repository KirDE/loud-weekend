import { EditionArrivalKind, type Prisma } from "@prisma/client";
import { z } from "zod";
import {
  readReviewedEdition,
  reviewedDescription,
  reviewedEditionShape,
  reviewedRowChange,
} from "./reviewed-edition.ts";

export const arrivalObservation = z.strictObject({
  ...reviewedEditionShape,
  facts: z
    .array(z.strictObject({ kind: z.enum(EditionArrivalKind), description: reviewedDescription }))
    .min(1)
    .max(Object.keys(EditionArrivalKind).length),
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
    checkedOn: new Date(record.checkedOn + "T00:00:00Z"),
  }));

export async function publishArrivalObservation(
  tx: Prisma.TransactionClient,
  record: ArrivalObservation,
) {
  if (new Set(record.facts.map((fact) => fact.kind)).size !== record.facts.length)
    throw new Error("Each arrival kind must appear once per import");
  await readReviewedEdition(tx, record);
  const { editionId } = record;
  const stored = await tx.editionArrivalFact.findMany({ where: { editionId } });
  let changed = false;
  for (const reviewed of arrivalRows(record)) {
    const { kind } = reviewed;
    const change = reviewedRowChange(
      stored.find((row) => row.kind === kind),
      reviewed,
    );
    if (!change) continue;
    changed ||= change === "guidance";
    await tx.editionArrivalFact.upsert({
      where: { editionId_kind: { editionId, kind } },
      create: reviewed,
      update: reviewed,
    });
  }
  return changed;
}
