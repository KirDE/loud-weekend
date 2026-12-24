import { notFound } from "next/navigation";
import { SubmissionIntro } from "@/components/SubmissionIntro";
import { supportedLanguages } from "@/lib/catalog/public";
import { localizedAlternates } from "@/lib/seo";
import type { Language } from "@/components/LanguageProvider";

const copy: Record<
  Language,
  { title: string; description: string; eyebrow: string; heading: string; intro: string }
> = {
  en: {
    title: "Submit a festival",
    description: "Suggest a European rock or metal festival using an official source.",
    eyebrow: "COMMUNITY SOURCES",
    heading: "Submit a festival",
    intro:
      "Every suggestion is reviewed before publication. Please link" +
      " only to the festival organizer or an official ticketing par" +
      "tner.",
  },
  de: {
    title: "Festival vorschlagen",
    description:
      "Schlage ein europäisches Rock- oder Metal-Festival mit einer offiziellen Quelle vor.",
    eyebrow: "QUELLEN AUS DER COMMUNITY",
    heading: "Festival vorschlagen",
    intro:
      "Jeder Vorschlag wird vor der Veröffentlichung geprüft. Bitte" +
      " verlinke nur den Veranstalter oder einen offiziellen Ticket" +
      "anbieter.",
  },
  ru: {
    title: "Предложить фестиваль",
    description: "Предложите европейский рок- или метал-фестиваль с официальным источником.",
    eyebrow: "ИСТОЧНИКИ СООБЩЕСТВА",
    heading: "Предложить фестиваль",
    intro:
      "Каждое предложение проверяется перед публикацией. Добавляйте" +
      " только сайт организатора или официального билетного партнёр" +
      "а.",
  },
};

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }) {
  const lang = (await params).lang as Language;
  if (!supportedLanguages.includes(lang)) return {};
  return {
    title: copy[lang].title,
    description: copy[lang].description,
    alternates: { canonical: `/${lang}/submit/`, languages: localizedAlternates("/submit/") },
  };
}

export default async function LocalizedSubmitPage({
  params,
}: {
  params: Promise<{ lang: string }>;
}) {
  const lang = (await params).lang as Language;
  if (!supportedLanguages.includes(lang)) notFound();
  return <SubmissionIntro />;
}
