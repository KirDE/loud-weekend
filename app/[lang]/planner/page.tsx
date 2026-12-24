import { notFound } from "next/navigation";
import { PlannerPage } from "@/components/PlannerPage";
import { supportedLanguages } from "@/lib/catalog/public";
import { getCatalog } from "@/lib/catalog/repository";
import { publicSeasonEditions, seasonYears } from "@/lib/catalog/seasons";
import { notificationDeliveryReady } from "@/lib/notification-providers";
import { localizedAlternates } from "@/lib/seo";

export const dynamic = "force-dynamic";
import type { Language } from "@/components/LanguageProvider";

const titles: Record<Language, string> = {
  en: "My festival plan",
  de: "Mein Festivalplan",
  ru: "Мой фестивальный план",
};

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }) {
  const lang = (await params).lang as Language;
  if (!supportedLanguages.includes(lang)) return {};
  return {
    title: titles[lang],
    alternates: { canonical: `/${lang}/planner/`, languages: localizedAlternates("/planner/") },
  };
}

export default async function LocalizedPlanner({ params }: { params: Promise<{ lang: string }> }) {
  const lang = (await params).lang as Language;
  if (!supportedLanguages.includes(lang)) notFound();
  const { festivals, editions, artists, discoveryLineups } = await getCatalog();
  return (
    <PlannerPage
      festivals={festivals}
      years={seasonYears(publicSeasonEditions(editions))}
      catalogueArtists={artists.map(({ name, slug, aliases }) => ({ name, slug, aliases }))}
      lineups={discoveryLineups}
      alertsAvailable={notificationDeliveryReady()}
    />
  );
}
