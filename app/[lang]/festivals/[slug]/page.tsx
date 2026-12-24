import { getPlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import { EditionHistory } from "@/components/EditionHistory";
import { db } from "@/lib/db";
import { readEditionHistory } from "@/lib/catalog/public-history";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { lineupDayProfileSlugs, lineupProfiles } from "@/lib/festival-lineup";
import type { Language } from "@/components/LanguageProvider";
import { FestivalDetail } from "@/components/FestivalDetail";
import { supportedLanguages } from "@/lib/catalog/public";
import { readCampingFacts } from "@/lib/catalog/camping-facts";
import { socialPreviewMetadata } from "@/lib/social-preview";
import { readFestivalOverview } from "@/lib/catalog/festival-overviews";
import { readArrivalFacts } from "@/lib/catalog/arrival-facts";
import { getCatalog } from "@/lib/catalog/repository";
import { relatedFestivalData } from "@/lib/planning";
import { festivalDescription, festivalMusicEvent, localizedAlternates } from "@/lib/seo";

export const dynamic = "force-dynamic";
export const dynamicParams = true;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ lang: string; slug: string }>;
}): Promise<Metadata> {
  const { lang, slug } = await params;
  const { festivals } = await getCatalog({ includeFreshness: true });
  const festival = festivals.find((item) => item.slug === slug);
  if (!festival || !supportedLanguages.includes(lang as Language)) return {};
  const canonical = `/${lang}/festivals/${festival.slug}/`;
  return {
    ...(festival.editionYear &&
      socialPreviewMetadata(
        { kind: "festivals", name: festival.name, slug: festival.slug, year: festival.editionYear },
        canonical,
        lang as Language,
      )),
    title: festival.name,
    description: festivalDescription(festival, lang as Language),
    alternates: {
      canonical,
      languages: localizedAlternates(`/festivals/${festival.slug}/`),
    },
  };
}

export default async function LocalizedFestivalPage({
  params,
}: {
  params: Promise<{ lang: string; slug: string }>;
}) {
  const { lang, slug } = await params;
  if (!supportedLanguages.includes(lang as Language)) notFound();
  const { festivals, artists, playlists, discoveryLineups } = await getCatalog({
    includeFreshness: true,
  });
  const item = festivals.find((festival) => festival.slug === slug);
  if (!item) notFound();
  const [arrivalFacts, campingFacts] = await Promise.all([
    readArrivalFacts(db, item),
    readCampingFacts(db, item),
  ]);
  const failures = item.editionYear
    ? await getPlaylistRefreshFailures(item.slug, item.editionYear)
    : {};
  const overview = await readFestivalOverview(db, item);
  const history =
    item.editionYear === undefined
      ? []
      : await readEditionHistory(db, item.slug, item.editionYear, item.officialUrl);
  const event = festivalMusicEvent(item, lang as Language);
  const profiles = lineupProfiles(item, artists);
  const artistSlugs = Object.fromEntries(profiles.map(({ name, slug }) => [name, slug]));
  return (
    <>
      {event && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(event).replace(/</g, "\\u003c") }}
        />
      )}
      <FestivalDetail
        overview={overview}
        item={item}
        arrivalFacts={arrivalFacts}
        campingFacts={campingFacts}
        {...relatedFestivalData(item, festivals, discoveryLineups)}
        artistSlugs={artistSlugs}
        lineupDayArtistSlugs={lineupDayProfileSlugs(item.lineupDays, artists)}
        artistPopularity={Object.fromEntries(
          profiles.map((artist) => [artist.name, artist.spotifyStats?.popularity ?? null]),
        )}
        playlist={playlists[item.slug]}
        playlistRefreshFailures={failures}
      />
      <EditionHistory entries={history} officialUrl={item.officialUrl} />
    </>
  );
}
