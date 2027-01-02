import { and, or } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import type { Database } from "../database.ts";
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
  database: Database,
  festivalSlug: string,
  editionYear: number,
): Promise<FieldChange[]> {
  const { createdAt, sourceId, evidence } = database.sql.public.CatalogPublication.columns;
  const newest = database.raw.sql`
    SELECT DISTINCT ON (changed.field) changed.field, publication."createdAt" AS "publishedAt",
           publication."sourceId", publication.evidence
    FROM "CatalogPublication" publication
    CROSS JOIN LATERAL unnest(publication.fields) AS changed(field)
    WHERE publication."festivalSlug" = ${festivalSlug} AND publication."editionYear" = ${editionYear}
    ORDER BY changed.field, publication."createdAt" DESC, publication.id DESC
  `.returnsRow({ field: "pg/text@1", publishedAt: createdAt, sourceId, evidence });
  const receipts = await database.query(newest.build());
  const ingested = receipts.flatMap(({ field, evidence }) => {
    const receipt = ingestionReceipt.safeParse(evidence).data;
    return receipt ? [{ field, ...receipt }] : [];
  });
  const observations = ingested.length
    ? await database.orm.public.IngestionEvidence.where((row) =>
        or(
          ...ingested.map(({ field, candidateId, evidenceIds }) =>
            and(row.field.eq(field), row.candidateId.eq(candidateId), row.id.in(evidenceIds)),
          ),
        ),
      )
        .select("field", "sourceUrl", "observedAt")
        .orderBy([(row) => row.observedAt.asc(), (row) => row.id.asc()])
        .all()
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
