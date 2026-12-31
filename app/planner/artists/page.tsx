import { FavoriteArtistsPage } from "@/components/FavoriteArtistsPage";
import { getCatalog } from "@/lib/catalog/repository";
import { plannerViews } from "@/lib/planner-views";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";
const { path, title } = plannerViews.artists;

export async function generateMetadata() {
  return {
    title: title[await requestLanguage()],
    robots: { index: false },
    alternates: { canonical: path },
  };
}

export default async function MyArtists() {
  const { artists, festivals, discoveryLineups } = await getCatalog();
  return (
    <FavoriteArtistsPage
      artists={artists.map(({ slug, name, aliases }) => ({ slug, name, aliases }))}
      festivals={festivals.map(({ slug, name, countryCode, editionYear, startDate, endDate }) => ({
        slug,
        name,
        countryCode,
        editionYear,
        startDate,
        endDate,
      }))}
      lineups={discoveryLineups}
    />
  );
}
