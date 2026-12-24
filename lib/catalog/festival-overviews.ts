import type { PrismaClient } from "@prisma/client";
import type { Festival } from "../domain/festival.ts";
import { isOnOfficialSite, officialSiteHost } from "../official-site.ts";
import type { SupportedLanguage } from "./public.ts";

export type PublicFestivalOverview = {
  checkedOn: string;
  sources: string[];
  summary: Record<SupportedLanguage, string>;
};

export async function readFestivalOverview(
  db: PrismaClient,
  item: Pick<Festival, "slug" | "editionYear" | "city" | "countryCode" | "officialUrl">,
): Promise<PublicFestivalOverview | undefined> {
  const organizerHost = officialSiteHost(item.officialUrl, { plain: true });
  if (!organizerHost || !item.city || item.editionYear === undefined) return;

  const row = await db.editionOverview.findFirst({
    where: {
      city: item.city,
      countryCode: item.countryCode,
      organizerHost,
      edition: {
        year: item.editionYear,
        festival: {
          slug: item.slug,
          city: item.city,
          countryCode: item.countryCode,
          officialUrl: item.officialUrl,
        },
      },
    },
    select: {
      checkedOn: true,
      sourceUrls: true,
      summaryEn: true,
      summaryDe: true,
      summaryRu: true,
    },
  });
  if (
    !row?.sourceUrls.length ||
    row.sourceUrls.some((url) => !isOnOfficialSite(url, item.officialUrl, { plainPage: true }))
  )
    return;

  return {
    checkedOn: row.checkedOn.toISOString().slice(0, 10),
    sources: row.sourceUrls,
    summary: { en: row.summaryEn, de: row.summaryDe, ru: row.summaryRu },
  };
}
