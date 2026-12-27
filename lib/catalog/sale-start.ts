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

/**
 * The calendar day at the festival. In a country with several time zones, the last one to end the day counts.
 * Node lists no zone for Kosovo.
 */
function localDay(countryCode: string, now: Date) {
  const zones = new Intl.Locale("und", { region: countryCode }).getTimeZones() ?? [];
  const [day] = (zones.length ? zones : ["UTC"])
    .map((timeZone) => new Intl.DateTimeFormat("sv-SE", { timeZone }).format(now))
    .toSorted();
  return day;
}

/** The announced start of the general sale. It says nothing once the day has passed or the sale is open. */
export async function readSaleStart(
  db: PrismaClient,
  item: Pick<
    Festival,
    "slug" | "editionYear" | "city" | "countryCode" | "officialUrl" | "ticketStatus"
  >,
  now = new Date(),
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
      opensOn: { gte: new Date(localDay(countryCode, now)) },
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
