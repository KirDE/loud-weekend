import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CountryContent } from "@/components/PublicCatalogPages";
import { getCatalog } from "@/lib/catalog/repository";
import { lineupsOfFestivals } from "@/lib/discovery-sort";
import { pluralForm } from "@/lib/festival-count";
export const dynamic = "force-dynamic";
export const dynamicParams = true;
export async function generateMetadata({
  params,
}: {
  params: Promise<{ code: string }>;
}): Promise<Metadata> {
  const code = (await params).code.toUpperCase();
  const { festivals } = await getCatalog({ includeComparisonTripFacts: true });
  const items = festivals.filter((item) => item.countryCode === code);
  return items.length
    ? {
        title: `Rock and metal festivals in ${items[0].country}`,
        description:
          `Official sources and edition information for ${items.length} festival ` +
          `${pluralForm("en", items.length, { one: "record", other: "records" })} in ${items[0].country}.`,
        alternates: { canonical: `/countries/${code.toLowerCase()}/` },
      }
    : {};
}
export default async function CountryPage({ params }: { params: Promise<{ code: string }> }) {
  const code = (await params).code.toUpperCase();
  const { festivals, discoveryLineups } = await getCatalog({ includeComparisonTripFacts: true });
  const items = festivals.filter((item) => item.countryCode === code);
  if (!items.length) notFound();
  return (
    <CountryContent
      countryCode={code}
      country={items[0].country}
      festivals={items}
      discoveryLineups={lineupsOfFestivals(items, discoveryLineups)}
    />
  );
}
