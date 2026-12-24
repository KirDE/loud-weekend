import type { Prisma } from "@prisma/client";
import { publicPage } from "../../public-page.ts";

const dateFields = ["startDate", "endDate"] as const;
type DateField = (typeof dateFields)[number];
/** The first address that is a page for readers becomes the public source. */
type DateEvidence = { observedAt: string; urls: readonly string[] };

/**
 * Store a source note for each published date that an accepted check confirms. The excerpt stays private.
 * A later check of the same page moves the time of its note, so it adds no duplicate.
 */
export async function recordConfirmedDates(
  tx: Prisma.TransactionClient,
  published: { editionId: string } & Record<DateField, string | null>,
  observed: Partial<Record<DateField, string>>,
  evidenceOf: (field: DateField) => DateEvidence | undefined,
) {
  for (const field of dateFields) {
    const evidence = evidenceOf(field);
    if (!evidence || !observed[field] || observed[field] !== published[field]) continue;
    const url = evidence.urls.map(publicPage).find(Boolean);
    if (!url) continue;
    const checkedAt = new Date(evidence.observedAt);
    const row = { editionId: published.editionId, field, url, note: "" };
    const stored = await tx.editionProvenance.findFirst({
      where: row,
      select: { id: true, checkedAt: true },
    });
    if (!stored) await tx.editionProvenance.create({ data: { ...row, checkedAt } });
    else if (stored.checkedAt < checkedAt)
      await tx.editionProvenance.update({ where: { id: stored.id }, data: { checkedAt } });
  }
}
