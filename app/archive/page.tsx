import { notFound } from "next/navigation";
import { hasArchiveRecords } from "@/lib/catalog/browse";
import { ArchiveContent } from "@/components/PublicCatalogPages";
import { getCatalog } from "@/lib/catalog/repository";
import { publicSeasonEditions, seasonYears } from "@/lib/catalog/seasons";
import { requestLanguage } from "@/lib/request-language";
export const dynamic = "force-dynamic";

const text = {
  en: {
    title: "Festival archives and future editions",
    description: "Browse provenance-aware Loud Weekend editions.",
  },
  de: {
    title: "Festivalarchiv und künftige Ausgaben",
    description: "Archivierte und künftige Festivalausgaben mit Quellenangaben auf Loud Weekend.",
  },
  ru: {
    title: "Архив фестивалей и будущие выпуски",
    description: "Архивные и будущие выпуски фестивалей с указанием источников на Loud Weekend.",
  },
};

export async function generateMetadata() {
  return { ...text[await requestLanguage()], alternates: { canonical: "/archive/" } };
}

export default async function ArchivePage() {
  const { editions } = await getCatalog();
  const publicEditions = publicSeasonEditions(editions);
  if (!hasArchiveRecords(publicEditions)) notFound();
  return (
    <ArchiveContent
      years={seasonYears(publicEditions)}
      archived={publicEditions.filter(({ recordState }) => recordState === "archived")}
      future={publicEditions.filter(({ recordState }) => recordState === "tracking")}
    />
  );
}
