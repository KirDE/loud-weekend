import { ArtistDirectory } from "@/components/ArtistDirectory";
import { artistDirectory, type ArtistSelection } from "@/lib/catalog/browse";
import { getCatalog } from "@/lib/catalog/repository";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";

const text = {
  en: {
    title: "Artists at European rock and metal festivals",
    description:
      "Find an artist by name or first letter and see the festivals that announced the act.",
  },
  de: {
    title: "Künstler auf europäischen Rock- und Metal-Festivals",
    description:
      "Künstler nach Name oder Anfangsbuchstabe finden und sehen, welche Festivals sie ankündigen.",
  },
  ru: {
    title: "Исполнители европейских рок- и метал-фестивалей",
    description:
      "Найдите исполнителя по имени или первой букве и узнайте, на каких фестивалях он объявлен.",
  },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

async function selection({ searchParams }: Props): Promise<ArtistSelection> {
  const { q, letter, page } = await searchParams;
  return {
    ...(typeof q === "string" && { query: q.slice(0, 80) }),
    ...(typeof letter === "string" && { letter }),
    ...(typeof page === "string" && /^[1-9]\d{0,3}$/.test(page) && { page: Number(page) }),
  };
}

export async function generateMetadata(props: Props) {
  // The sitemap lists every artist, so a search engine needs only the first page of the directory.
  const isPart = Object.keys(await selection(props)).length > 0;
  return {
    ...text[await requestLanguage()],
    alternates: { canonical: "/artists/" },
    ...(isPart && { robots: { index: false, follow: true } }),
  };
}

export default async function ArtistsPage(props: Props) {
  const [catalog, chosen, language] = await Promise.all([
    getCatalog(),
    selection(props),
    requestLanguage(),
  ]);
  const data = artistDirectory(
    [...catalog.artists, ...catalog.pastArtists],
    catalog.discoveryLineups.artistSlugsByFestival,
    chosen,
    language,
  );
  return <ArtistDirectory data={data} />;
}
