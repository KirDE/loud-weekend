import type { PrismaClient } from "@prisma/client";
import type { Festival } from "../domain/festival.ts";
import { isOnOfficialSite, officialSiteHost } from "../official-site.ts";

export type PublicSaleStart = {
  opensOn: string;
  /** Local time of the festival as HH:MM. */
  opensAt?: string;
  sourceUrl: string;
  checkedOn: string;
};

/** The announced start of the general sale. It says nothing once the day has passed or the sale is open. */
export async function readSaleStart(
  db: PrismaClient,
  item: Pick<
    Festival,
    "slug" | "editionYear" | "city" | "countryCode" | "officialUrl" | "ticketStatus"
  >,
  today = new Date().toISOString().slice(0, 10),
): Promise<PublicSaleStart | undefined> {
  const organizerHost = officialSiteHost(item.officialUrl);
  if (item.ticketStatus !== "not_on_sale" || !organizerHost || !item.city || !item.editionYear)
    return;
  const { slug, city, countryCode, editionYear } = item;
  const row = await db.editionSaleStart.findFirst({
    where: {
      city,
      countryCode,
      organizerHost,
      editionYear,
      opensOn: { gte: new Date(today) },
      edition: { year: editionYear, recordState: "CURRENT", festival: { slug } },
    },
  });
  if (!row || !isOnOfficialSite(row.sourceUrl, item.officialUrl)) return;
  return {
    opensOn: row.opensOn.toISOString().slice(0, 10),
    ...(row.opensAt && { opensAt: row.opensAt }),
    sourceUrl: row.sourceUrl,
    checkedOn: row.checkedOn.toISOString().slice(0, 10),
  };
}
