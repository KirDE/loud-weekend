import { notFound } from "next/navigation";
import { MonthContent } from "@/components/PublicCatalogPages";
import { festivalOverlapsMonth } from "@/lib/festival-dates";
import { getCatalog } from "@/lib/catalog/repository";
import { lineupsOfFestivals } from "@/lib/discovery-sort";
import { requestLanguage } from "@/lib/request-language";
export const dynamic = "force-dynamic";
export const dynamicParams = true;
const text = {
  en: (month: string) => ({
    title: `European festivals in ${month}`,
    description: `Rock and metal festivals in Europe in ${month}: dates, lineups and tickets.`,
  }),
  de: (month: string) => ({
    title: `Europäische Festivals im ${month}`,
    description: `Rock- und Metal-Festivals in Europa im ${month}: Termine, Line-ups und Tickets.`,
  }),
  ru: (month: string) => ({
    title: `Фестивали Европы: ${month}`,
    description: `Рок- и метал-фестивали Европы, ${month}: даты, лайнапы и билеты.`,
  }),
};
export async function generateMetadata({ params }: { params: Promise<{ month: string }> }) {
  const month = (await params).month;
  if (!/^(?:0[1-9]|1[0-2])$/.test(month)) return {};
  const language = await requestLanguage();
  const name = new Intl.DateTimeFormat(language, { month: "long", timeZone: "UTC" }).format(
    Date.UTC(2000, Number(month) - 1),
  );
  return { ...text[language](name), alternates: { canonical: `/months/${month}/` } };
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
