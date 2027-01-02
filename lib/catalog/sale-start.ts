import { and } from "@prisma/orm-postgres/orm-client";
import type { Database } from "../database.ts";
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

type SaleEdition = Pick<
  Festival,
  "slug" | "editionYear" | "city" | "countryCode" | "officialUrl" | "ticketStatus"
>;

/** The announced start of the general sale. It says nothing once the day has passed or the sale is open. */
export async function readSaleStart(
  database: Database,
  item: SaleEdition,
  now = new Date(),
): Promise<PublicSaleStart | undefined> {
  const organizerHost = officialSiteHost(item.officialUrl);
  if (item.ticketStatus !== "not_on_sale" || !organizerHost || !item.city || !item.editionYear)
    return;
  const { slug, city, countryCode, editionYear } = item;
  const row = await database.orm.public.EditionSaleStart.where({
    city,
    countryCode,
    organizerHost,
    editionYear,
  })
    .where((sale) =>
      sale.edition.some((edition) =>
        and(
          edition.year.eq(editionYear),
          edition.recordState.eq("CURRENT"),
          edition.festival.some({ slug }),
        ),
      ),
    )
    .first();
  return publicSaleStart(item, row, now);
}

export function publicSaleStart(
  item: Pick<SaleEdition, "countryCode" | "officialUrl">,
  row: { opensOn: string; opensAt: string | null; sourceUrl: string; checkedOn: string } | null,
  now = new Date(),
): PublicSaleStart | undefined {
  if (!row || row.opensOn < localDay(item.countryCode, now)) return;
  if (!isOnOfficialSite(row.sourceUrl, item.officialUrl)) return;
  return {
    opensOn: row.opensOn,
    ...(row.opensAt && { opensAt: row.opensAt }),
    sourceUrl: row.sourceUrl,
    checkedOn: row.checkedOn,
  };
}
