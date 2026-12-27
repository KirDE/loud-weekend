import { publicSeasonEditions, seasonYears } from "@/lib/catalog/seasons";
import { HomeCatalogue } from "@/components/HomeCatalogue";
import { getHomeCatalog, homeMetadata } from "@/lib/home-metadata";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  const [language, { festivals }] = await Promise.all([requestLanguage(), getHomeCatalog()]);
  return {
    ...homeMetadata(language, festivals),
    alternates: { canonical: "/" },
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
