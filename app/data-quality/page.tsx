import { DataQualityContent } from "@/components/DataQualityContent";
import { dataQualityCopy } from "@/lib/data-quality-copy";
import { summarizeDataQuality } from "@/lib/catalog/data-quality";
import { getCatalog } from "@/lib/catalog/repository";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  return {
    title: dataQualityCopy[await requestLanguage()].title,
    alternates: { canonical: "/data-quality/" },
  };
}

async function readQuality() {
  try {
    return summarizeDataQuality(
      await getCatalog({ includeFreshness: true, requireTimetableEvidence: true }),
    );
  } catch {
    // Do not serialize connection diagnostics or source failures into the page.
    return undefined;
  }
}

export default async function DataQualityPage() {
  return <DataQualityContent data={await readQuality()} />;
}
