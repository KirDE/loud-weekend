import { publicSeasonEditions, seasonYears } from "@/lib/catalog/seasons";
import { HomeCatalogue } from "@/components/HomeCatalogue";
import { getHomeCatalog, homeMetadata } from "@/lib/home-metadata";
import { localizedAlternates } from "@/lib/seo";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  const { festivals } = await getHomeCatalog();
  return {
    ...homeMetadata("en", festivals),
    alternates: { canonical: "/", languages: localizedAlternates("/") },
  };
}

export default async function Home() {
  const { editions, freshness, payload } = await getHomeCatalog();
  return (
    <HomeCatalogue
      catalogue={payload}
      freshness={freshness}
      years={seasonYears(publicSeasonEditions(editions))}
    />
  );
}
