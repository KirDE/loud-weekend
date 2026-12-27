import { CountriesContent } from "@/components/CatalogueBrowse";
import { festivalCountries } from "@/lib/catalog/browse";
import { getCatalog } from "@/lib/catalog/repository";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";

const text = {
  en: {
    title: "Rock and metal festivals by country",
    description:
      "All European countries with festivals on Loud Weekend and the number of festivals.",
  },
  de: {
    title: "Rock- und Metal-Festivals nach Land",
    description:
      "Alle europäischen Länder mit Festivals auf Loud Weekend und die Zahl der Festivals.",
  },
  ru: {
    title: "Рок- и метал-фестивали по странам",
    description: "Все страны Европы с фестивалями на Loud Weekend и число фестивалей.",
  },
};

export async function generateMetadata() {
  return { ...text[await requestLanguage()], alternates: { canonical: "/countries/" } };
}

export default async function CountriesPage() {
  const { festivals } = await getCatalog();
  return <CountriesContent countries={festivalCountries(festivals)} />;
}
