import { notFound } from "next/navigation";
import { NotificationSettings } from "@/components/NotificationSettings";
import { supportedLanguages } from "@/lib/catalog/public";
import { getCatalog } from "@/lib/catalog/repository";
import { alertCatalogue } from "@/lib/saved-alerts";
import { localizedAlternates } from "@/lib/seo";
import type { Language } from "@/components/LanguageProvider";

export const dynamic = "force-dynamic";

const titles: Record<Language, string> = {
  en: "Notification settings",
  de: "Benachrichtigungen",
  ru: "Настройки уведомлений",
};

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }) {
  const lang = (await params).lang as Language;
  if (!supportedLanguages.includes(lang)) return {};
  return {
    title: titles[lang],
    alternates: {
      canonical: `/${lang}/notifications/`,
      languages: localizedAlternates("/notifications/"),
    },
  };
}

export default async function LocalizedNotifications({
  params,
}: {
  params: Promise<{ lang: string }>;
}) {
  const lang = (await params).lang as Language;
  if (!supportedLanguages.includes(lang)) notFound();
  return <NotificationSettings catalogue={alertCatalogue(await getCatalog())} />;
}
