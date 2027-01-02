import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { DatabaseReader } from "../database.ts";
import { officialSiteHost } from "../official-site.ts";

const text = z.string().trim().min(1).max(2000);
export const reviewedDescription = z.strictObject({ en: text, de: text, ru: text });

/** The edition, place, organizer page and check date that every reviewed observation names. */
export const reviewedEditionShape = {
  editionId: z.string().min(1),
  festivalSlug: z.string().min(1),
  editionYear: z.number().int().positive(),
  city: z.string().min(1),
  countryCode: z.string().regex(/^[A-Z]{2}$/),
  organizerHost: z.string().min(1),
  sourceUrl: z.url(),
  checkedOn: z.iso.date(),
};

/** Read the edition only while the observation still matches the current catalogue. */
export async function readReviewedEdition(
  tx: DatabaseReader,
  record: z.infer<z.ZodObject<typeof reviewedEditionShape>>,
) {
  if (officialSiteHost(record.sourceUrl) !== record.organizerHost)
    throw new Error("The primary source must be on the organizer's HTTPS host");
  const edition = await tx.orm.public.FestivalEdition.where({ id: record.editionId })
    .select("year", "recordState", "endDate")
    .include("festival", (row) => row.select("slug", "city", "officialUrl", "countryCode"))
    .firstOrThrow();
  const festival = edition.festival!;
  if (
    edition.recordState !== "CURRENT" ||
    edition.year !== record.editionYear ||
    festival.slug !== record.festivalSlug ||
    festival.city !== record.city ||
    festival.countryCode !== record.countryCode ||
    officialSiteHost(festival.officialUrl) !== record.organizerHost
  )
    throw new Error(
      "The reviewed city, country and organizer must match the exact catalogue edition",
    );
  return edition;
}

/** The columns that an observation sets. A plain text also fills a column of a fixed length. */
type Reviewed<Row> = { [Column in keyof Row]?: unknown };

/** Whether a row holds this guidance, whatever the dates of the two checks. */
export const holdsGuidance = <Row extends { checkedOn: string }>(
  stored: Row,
  reviewed: Reviewed<Row>,
) => isDeepStrictEqual({ ...stored, ...reviewed, checkedOn: stored.checkedOn }, stored);

/** A later check of the same guidance only moves its date. It is not a published change. */
export function reviewedRowChange<Row extends { checkedOn: string }>(
  stored: Row | undefined,
  reviewed: Reviewed<Row> & { checkedOn: string },
) {
  if (!stored) return "guidance";
  const { checkedOn } = reviewed;
  if (stored.checkedOn > checkedOn)
    throw new Error("The import cannot overwrite more recently reviewed guidance");
  if (!holdsGuidance(stored, reviewed)) return "guidance";
  return stored.checkedOn < checkedOn ? "checkDate" : undefined;
}
