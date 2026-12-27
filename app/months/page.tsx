import { MonthsContent } from "@/components/CatalogueBrowse";
import { festivalMonths } from "@/lib/catalog/browse";
import { getCatalog } from "@/lib/catalog/repository";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";

const text = {
  en: {
    title: "Rock and metal festivals by month",
    description: "All months with European festivals on Loud Weekend and the number of festivals.",
  },
  de: {
    title: "Rock- und Metal-Festivals nach Monat",
    description:
      "Alle Monate mit europäischen Festivals auf Loud Weekend und die Zahl der Festivals.",
  },
  ru: {
    title: "Рок- и метал-фестивали по месяцам",
    description: "Все месяцы с европейскими фестивалями на Loud Weekend и число фестивалей.",
  },
};

export async function generateMetadata() {
  return { ...text[await requestLanguage()], alternates: { canonical: "/months/" } };
}

export default async function MonthsPage() {
  const { festivals } = await getCatalog();
  return <MonthsContent months={festivalMonths(festivals)} />;
}
