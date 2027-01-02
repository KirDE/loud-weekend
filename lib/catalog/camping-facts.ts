import { and } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader } from "../database.ts";
import type { Festival, PublicCampingFact } from "../domain/festival.ts";
import { isOnOfficialSite, officialSiteHost } from "../official-site.ts";

export const campingFactFields = [
  "editionYear",
  "organizerHost",
  "countryCode",
  "city",
  "field",
  "descriptionEn",
  "descriptionDe",
  "descriptionRu",
  "earliestDate",
  "sourceUrl",
  "checkedOn",
] as const;
type CampingRow = {
  editionYear: number;
  organizerHost: string;
  countryCode: string;
  city: string;
  field: PublicCampingFact["field"];
  earliestDate: string | null;
  sourceUrl: string;
  checkedOn: string;
} & Record<"descriptionEn" | "descriptionDe" | "descriptionRu", string | null>;
type CampingEdition = Pick<
  Festival,
  "slug" | "editionYear" | "city" | "countryCode" | "officialUrl"
>;

export async function readCampingFacts(
  database: DatabaseReader,
  item: CampingEdition,
): Promise<PublicCampingFact[]> {
  const organizerHost = officialSiteHost(item.officialUrl);
  if (!organizerHost || !item.city || item.editionYear === undefined) return [];

  const { slug, city, countryCode, editionYear, officialUrl } = item;
  const rows = await database.orm.public.EditionCampingFact.where({
    editionYear,
    city,
    countryCode,
    organizerHost,
  })
    .where((fact) =>
      fact.edition.some((edition) =>
        and(
          edition.year.eq(editionYear),
          edition.festival.some({ slug, city, countryCode, officialUrl }),
        ),
      ),
    )
    .select(...campingFactFields)
    .orderBy((fact) => fact.field.asc())
    .all();
  return publicCampingFacts(item, rows);
}

export function publicCampingFacts(
  item: CampingEdition,
  rows: readonly CampingRow[],
): PublicCampingFact[] {
  const organizerHost = officialSiteHost(item.officialUrl);
  if (!organizerHost || !item.city || item.editionYear === undefined) return [];
  const facts: PublicCampingFact[] = [];
  for (const row of rows) {
    if (!(
      row.editionYear === item.editionYear &&
      row.countryCode === item.countryCode &&
      row.city === item.city &&
      row.organizerHost === organizerHost &&
      isOnOfficialSite(row.sourceUrl, item.officialUrl)
    ))
      continue;
    const source = {
      sourceUrl: row.sourceUrl,
      checkedOn: row.checkedOn,
    };
    if (row.field === "arrival") {
      if (row.earliestDate)
        facts.push({
          ...source,
          field: row.field,
          earliestDate: row.earliestDate,
        });
    } else if (row.descriptionEn && row.descriptionDe && row.descriptionRu) {
      facts.push({
        ...source,
        field: row.field,
        description: { en: row.descriptionEn, de: row.descriptionDe, ru: row.descriptionRu },
      });
    }
  }
  return facts;
}
