import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CountryContent } from "@/components/PublicCatalogPages";
import { getCatalog } from "@/lib/catalog/repository";
import { lineupsOfFestivals } from "@/lib/discovery-sort";
import { localizedCountryName } from "@/lib/country-names";
import { festivalNoun, pluralForm } from "@/lib/festival-count";
import { requestLanguage } from "@/lib/request-language";
export const dynamic = "force-dynamic";
export const dynamicParams = true;
// Some names need an article after "in", for example the Netherlands, so each text only names the country.
const text = {
  en: (country: string, count: number) => ({
    title: `Rock and metal festivals: ${country}`,
    description:
      `${country}: official sources and edition information for ${count} festival ` +
      `${pluralForm("en", count, { one: "record", other: "records" })}.`,
  }),
  de: (country: string, count: number) => ({
    title: `Rock- und Metal-Festivals: ${country}`,
    description:
      `${country}: ${count} ${festivalNoun("de", count)} ` +
      "mit offiziellen Quellen und Angaben zur Ausgabe.",
  }),
  ru: (country: string, count: number) => ({
    title: `Рок- и метал-фестивали: ${country}`,
    description:
      `${country}: ${count} ${festivalNoun("ru", count)} ` +
      "с официальными источниками и сведениями о выпусках.",
  }),
};
export async function generateMetadata({
  params,
}: {
  params: Promise<{ code: string }>;
}): Promise<Metadata> {
  const code = (await params).code.toUpperCase();
  const [language, { festivals }] = await Promise.all([
    requestLanguage(),
    getCatalog({ includeComparisonTripFacts: true }),
  ]);
  const items = festivals.filter((item) => item.countryCode === code);
  if (!items.length) return {};
  return {
    ...text[language](localizedCountryName(items[0].country, language), items.length),
    alternates: { canonical: `/countries/${code.toLowerCase()}/` },
  };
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
