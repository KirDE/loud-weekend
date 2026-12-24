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

export async function publishArrivalObservation(
  tx: Prisma.TransactionClient,
  record: ArrivalObservation,
) {
  if (new Set(record.facts.map((fact) => fact.kind)).size !== record.facts.length)
    throw new Error("Each arrival kind must appear once per import");
  await readReviewedEdition(tx, record);
  const { editionId, editionYear, countryCode, organizerHost, sourceUrl } = record;
  const stored = await tx.editionArrivalFact.findMany({ where: { editionId } });
  let changed = false;
  for (const { kind, description } of record.facts) {
    const reviewed = {
      editionYear,
      countryCode,
      organizerHost,
      descriptionEn: description.en,
      descriptionDe: description.de,
      descriptionRu: description.ru,
      sourceUrl,
      supportingSourceUrl: null,
      checkedOn: new Date(record.checkedOn + "T00:00:00Z"),
    };
    const change = reviewedRowChange(
      stored.find((row) => row.kind === kind),
      reviewed,
    );
    if (!change) continue;
    changed ||= change === "guidance";
    await tx.editionArrivalFact.upsert({
      where: { editionId_kind: { editionId, kind } },
      create: { editionId, kind, ...reviewed },
      update: reviewed,
    });
  }
  return changed;
}
