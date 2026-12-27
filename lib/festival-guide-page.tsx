import { FestivalGuideContent } from "@/components/FestivalGuideContent";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { getCatalog } from "./catalog/repository";
import { festivalGuides, isGuideTopic, selectGuideEditions } from "./festival-guides";
import type { Language } from "./language-preference";

export function festivalGuideMetadata(topic: string, language: Language): Metadata {
  if (!isGuideTopic(topic)) return {};
  const copy = festivalGuides[topic][language];
  return {
    title: copy.title,
    description: copy.intro,
    alternates: { canonical: `/guides/${topic}/` },
  };
}

export async function FestivalGuide({ topic }: { topic: string }) {
  if (!isGuideTopic(topic)) notFound();
  const { editions } = await getCatalog();
  const items = selectGuideEditions(topic, editions).map(
    ({ slug, editionYear, name, startDate, endDate }) => ({
      slug,
      editionYear,
      name,
      startDate,
      endDate,
    }),
  );
  return <FestivalGuideContent topic={topic} items={items} />;
}
