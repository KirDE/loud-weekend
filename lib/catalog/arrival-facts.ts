import { and } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader } from "../database.ts";
import type { FestivalEdition } from "../domain/edition.ts";
import { editionOnHiatus } from "../edition-lifecycle.ts";
import type { Festival, PublicArrivalFact } from "../domain/festival.ts";
import { isOnOfficialSite, officialSiteHost } from "../official-site.ts";

/** Without the edition: the public projection compares the copied year, country and host. */
export const arrivalFactFields = [
  "editionYear",
  "organizerHost",
  "countryCode",
  "kind",
  "descriptionEn",
  "descriptionDe",
  "descriptionRu",
  "sourceUrl",
  "checkedOn",
] as const;
type ArrivalRow = Omit<PublicArrivalFact, "description"> &
  Record<"descriptionEn" | "descriptionDe" | "descriptionRu", string> & {
    editionYear: number;
    organizerHost: string;
    countryCode: string;
  };
type ArrivalEdition = Pick<Festival, "slug" | "editionYear" | "countryCode" | "officialUrl">;

export async function readArrivalFacts(
  database: DatabaseReader,
  item: ArrivalEdition &
    Pick<Festival, "editionLifecycle"> &
    Partial<Pick<FestivalEdition, "recordState">>,
): Promise<PublicArrivalFact[]> {
  if (item.recordState !== "archived" && editionOnHiatus(item)) return [];

  const organizerHost = officialSiteHost(item.officialUrl);
  if (!organizerHost || item.editionYear === undefined) return [];

  const { slug, countryCode, editionYear } = item;
  const rows = await database.orm.public.EditionArrivalFact.where({
    organizerHost,
    countryCode,
    editionYear,
  })
    .where((fact) =>
      fact.edition.some((edition) =>
        and(edition.year.eq(editionYear), edition.festival.some({ slug })),
      ),
    )
    .select(...arrivalFactFields)
    .orderBy((fact) => fact.kind.asc())
    .all();

  return publicArrivalFacts(item, rows);
}

export function publicArrivalFacts(
  item: ArrivalEdition,
  rows: readonly ArrivalRow[],
): PublicArrivalFact[] {
  const organizerHost = officialSiteHost(item.officialUrl);
  if (!organizerHost || item.editionYear === undefined) return [];
  return rows
    .filter(
      (row) =>
        row.editionYear === item.editionYear &&
        row.countryCode === item.countryCode &&
        row.organizerHost === organizerHost &&
        isOnOfficialSite(row.sourceUrl, item.officialUrl),
    )
    .map((row) => ({
      kind: row.kind,
      description: { en: row.descriptionEn, de: row.descriptionDe, ru: row.descriptionRu },
      sourceUrl: row.sourceUrl,
      checkedOn: row.checkedOn,
    }));
}
