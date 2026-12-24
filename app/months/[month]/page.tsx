import { notFound } from "next/navigation";
import { MonthContent } from "@/components/PublicCatalogPages";
import { festivalOverlapsMonth } from "@/lib/festival-dates";
import { getCatalog } from "@/lib/catalog/repository";
import { lineupsOfFestivals } from "@/lib/discovery-sort";
export const dynamic = "force-dynamic";
export const dynamicParams = true;
export async function generateMetadata({ params }: { params: Promise<{ month: string }> }) {
  const month = (await params).month;
  if (!/^(?:0[1-9]|1[0-2])$/.test(month)) return {};
  const name = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(
    Date.UTC(2000, Number(month) - 1),
  );
  return {
    title: `European festivals in ${name}`,
    description: `Rock and metal festivals in Europe in ${name}: dates, lineups and tickets.`,
    alternates: { canonical: `/months/${month}/` },
  };
}
export default async function MonthPage({ params }: { params: Promise<{ month: string }> }) {
  const month = (await params).month;
  const { festivals, discoveryLineups } = await getCatalog({ includeComparisonTripFacts: true });
  const items = festivals.filter(
    (item) => /^\d{2}$/.test(month) && festivalOverlapsMonth(item, Number(month)),
  );
  if (!items.length) notFound();
  return (
    <MonthContent
      month={month}
      festivals={items}
      discoveryLineups={lineupsOfFestivals(items, discoveryLineups)}
    />
  );
}
