import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { FieldChange } from "../edition-source-notes.ts";
import { publicPage } from "../public-page.ts";

const ingestionReceipt = z.object({
  candidateId: z.string(),
  sourceUrl: z.string(),
  evidenceIds: z.array(z.string()),
});
const refreshReceipt = z.object({
  sourceEvidence: z.object({
    kind: z.literal("scoped-refresh"),
    evidence: z.array(
      z.object({ field: z.string(), sourceUrl: z.string(), observedAt: z.iso.datetime() }),
    ),
  }),
});

/**
 * Read the newest publication of each field of one edition. Only published receipts count:
 * a pending candidate, a preview or an unchanged check is no change. Confirmed dates have their own note.
 */
export async function readFieldChanges(
  database: Pick<PrismaClient, "$queryRaw" | "ingestionEvidence">,
  festivalSlug: string,
  editionYear: number,
): Promise<FieldChange[]> {
  const receipts = await database.$queryRaw<
    { field: string; publishedAt: Date; sourceId: string; evidence: Prisma.JsonValue }[]
  >`
    SELECT DISTINCT ON (changed.field) changed.field, publication."createdAt" AS "publishedAt",
           publication."sourceId", publication.evidence
    FROM "CatalogPublication" publication
    CROSS JOIN LATERAL unnest(publication.fields) AS changed(field)
    WHERE publication."festivalSlug" = ${festivalSlug} AND publication."editionYear" = ${editionYear}
    ORDER BY changed.field, publication."createdAt" DESC, publication.id DESC
  `;
  const ingested = receipts.flatMap(({ field, evidence }) => {
    const receipt = ingestionReceipt.safeParse(evidence).data;
    return receipt ? [{ field, ...receipt }] : [];
  });
  const observations = ingested.length
    ? await database.ingestionEvidence.findMany({
        where: {
          OR: ingested.map(({ field, candidateId, evidenceIds }) => ({
            field,
            candidateId,
            id: { in: evidenceIds },
          })),
        },
        select: { field: true, sourceUrl: true, observedAt: true },
        orderBy: [{ observedAt: "asc" }, { id: "asc" }],
      })
    : [];
  return receipts.flatMap(({ field, publishedAt, sourceId, evidence }) => {
    const receipt = ingested.find((item) => item.field === field);
    // The other reviewed writers store their own source note together with the change.
    if (!receipt && !sourceId.startsWith("admin:")) return [];
    const observed = (
      receipt
        ? observations
        : (refreshReceipt.safeParse(evidence).data?.sourceEvidence.evidence ?? [])
    ).find((item) => item.field === field);
    const url = observed && (publicPage(observed.sourceUrl) ?? publicPage(receipt?.sourceUrl));
    const checkedAt = new Date(observed?.observedAt ?? publishedAt).toISOString();
    return [
      { field, checkedAt, ...(url && { url }), ...(!observed && { publishedOnly: true as const }) },
    ];
  });
}
