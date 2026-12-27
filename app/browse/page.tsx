import { CatalogueBrowse } from "@/components/CatalogueBrowse";
import { catalogueBrowse } from "@/lib/catalog/browse";
import { getCatalog } from "@/lib/catalog/repository";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";

const text = {
  en: {
    title: "Browse the festival catalogue",
    description: "Find festival countries, months, artists and edition records.",
  },
  de: {
    title: "Festivalkatalog",
    description: "Festivals nach Land, Monat, Künstler oder Ausgabe finden.",
  },
  ru: {
    title: "Каталог фестивалей",
    description: "Фестивали по странам, месяцам, артистам и выпускам.",
  },
};

export async function generateMetadata() {
  return { ...text[await requestLanguage()], alternates: { canonical: "/browse/" } };
}

export default async function BrowsePage() {
  const { festivals, editions, artists } = await getCatalog();
  return <CatalogueBrowse data={catalogueBrowse(festivals, editions, artists)} />;
}
