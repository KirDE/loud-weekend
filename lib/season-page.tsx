import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EditionYearContent } from "@/components/PublicCatalogPages";
import { hasArchiveRecords } from "@/lib/catalog/browse";
import { parseSeasonYear, publicSeasonEditions, seasonYears } from "@/lib/catalog/seasons";
import { getHomeCatalog } from "@/lib/home-metadata";
import type { Language } from "@/lib/language-preference";

async function readSeason(rawYear: string) {
  const year = parseSeasonYear(rawYear);
  if (year === undefined) notFound();
  const { editions } = await getHomeCatalog();
  const publicEditions = publicSeasonEditions(editions);
  const items = publicEditions.filter(({ editionYear }) => editionYear === year);
  if (!items.length) notFound();
  return {
    year,
    items,
    years: seasonYears(publicEditions),
    hasArchive: hasArchiveRecords(publicEditions),
  };
}

export async function seasonMetadata(rawYear: string, language: Language): Promise<Metadata> {
  const { year } = await readSeason(rawYear);
  const title = {
    en: `${year} festival editions`,
    de: `Festivalausgaben ${year}`,
    ru: `Выпуски фестивалей ${year} года`,
  };
  const description = {
    en: `European rock and metal festivals in ${year}: dates, lineups and official sources.`,
    de: `Europäische Rock- und Metal-Festivals ${year}: Termine, Line-ups und offizielle Quellen.`,
    ru: `Рок- и метал-фестивали Европы ${year} года: даты, лайнапы и официальные источники.`,
  };
  return {
    title: title[language],
    description: description[language],
    alternates: { canonical: `/editions/${year}/` },
  };
}

export async function renderSeason(rawYear: string) {
  return <EditionYearContent {...await readSeason(rawYear)} />;
}
