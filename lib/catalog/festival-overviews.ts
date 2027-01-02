import { and } from "@prisma/orm-postgres/orm-client";
import type { Database } from "../database.ts";
import { listValues } from "../database-values.ts";
import type { Festival } from "../domain/festival.ts";
import { isOnOfficialSite, officialSiteHost } from "../official-site.ts";
import type { Language } from "../language-preference.ts";

export type PublicFestivalOverview = {
  checkedOn: string;
  sources: string[];
  summary: Record<Language, string>;
};

export async function readFestivalOverview(
  database: Database,
  item: Pick<Festival, "slug" | "editionYear" | "city" | "countryCode" | "officialUrl">,
): Promise<PublicFestivalOverview | undefined> {
  const { slug, editionYear: year, city, countryCode, officialUrl } = item;
  const organizerHost = officialSiteHost(officialUrl, { plain: true });
  if (!organizerHost || !city || year === undefined) return;

  const row = await database.orm.public.EditionOverview.where({ city, countryCode, organizerHost })
    .where((overview) =>
      overview.edition.some((edition) =>
        and(edition.year.eq(year), edition.festival.some({ slug, city, countryCode, officialUrl })),
      ),
    )
    .select("checkedOn", "sourceUrls", "summaryEn", "summaryDe", "summaryRu")
    .first();
  const sources = listValues(row?.sourceUrls ?? null);
  if (
    !row ||
    !sources.length ||
    sources.some((url) => !isOnOfficialSite(url, item.officialUrl, { plainPage: true }))
  )
    return;

  return {
    checkedOn: row.checkedOn,
    sources,
    summary: { en: row.summaryEn, de: row.summaryDe, ru: row.summaryRu },
  };
}
