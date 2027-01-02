import { getPlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import { EditionHistory } from "@/components/EditionHistory";
import { StructuredData } from "@/components/StructuredData";
import { database } from "@/lib/database";
import { db } from "@/lib/db";
import { readEditionHistory } from "@/lib/catalog/public-history";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { lineupDayProfileSlugs, lineupProfiles } from "@/lib/festival-lineup";
import { FestivalDetail } from "@/components/FestivalDetail";
import { readCampingFacts } from "@/lib/catalog/camping-facts";
import { socialPreviewMetadata } from "@/lib/social-preview";
import { readFestivalOverview } from "@/lib/catalog/festival-overviews";
import { readSaleStart } from "@/lib/catalog/sale-start";
import { readArrivalFacts } from "@/lib/catalog/arrival-facts";
import { readFieldChanges } from "@/lib/catalog/field-changes";
import { notificationDeliveryReady } from "@/lib/notification-providers";
import { getCatalog } from "@/lib/catalog/repository";
import { relatedFestivalData } from "@/lib/planning";
import { requestLanguage } from "@/lib/request-language";
import { canonicalPath, festivalDescription, festivalMusicEvent } from "@/lib/seo";
import { ticketsCheckedAt } from "@/lib/tickets";

export const dynamic = "force-dynamic";
export const dynamicParams = true;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const [language, { festivals }] = await Promise.all([
    requestLanguage(),
    getCatalog({ includeFreshness: true }),
  ]);
  const requestedSlug = (await params).slug;
  const festival = festivals.find(({ slug }) => slug === requestedSlug);
  if (!festival) return {};
  const canonical = canonicalPath(`/festivals/${festival.slug}`);
  return {
    ...(festival.editionYear &&
      socialPreviewMetadata(
        { kind: "festivals", name: festival.name, slug: festival.slug, year: festival.editionYear },
        canonical,
        language,
      )),
    title: festival.name,
    description: festivalDescription(festival, language),
    alternates: { canonical },
  };
}

export default async function FestivalPage({ params }: { params: Promise<{ slug: string }> }) {
  const { festivals, editions, artists, playlists, discoveryLineups } = await getCatalog({
    includeFreshness: true,
  });
  const requestedSlug = (await params).slug;
  const item = festivals.find(({ slug }) => slug === requestedSlug);
  if (!item) notFound();
  const [arrivalFacts, campingFacts] = await Promise.all([
    readArrivalFacts(db, item),
    readCampingFacts(db, item),
  ]);
  const failures = item.editionYear
    ? await getPlaylistRefreshFailures(item.slug, item.editionYear)
    : {};
  const [overview, saleStart] = await Promise.all([
    readFestivalOverview(database, item),
    readSaleStart(database, item),
  ]);
  const [history, fieldChanges] =
    item.editionYear === undefined
      ? [[], []]
      : await Promise.all([
          readEditionHistory(database, item.slug, item.editionYear, item.officialUrl),
          readFieldChanges(database, item.slug, item.editionYear),
        ]);
  const provenance = editions.find(
    ({ slug, editionYear }) => slug === item.slug && editionYear === item.editionYear,
  )?.provenance;
  const event = festivalMusicEvent(item, await requestLanguage());
  const profiles = lineupProfiles(item, artists);
  const artistSlugs = Object.fromEntries(profiles.map(({ name, slug }) => [name, slug]));
  return (
    <>
      <StructuredData data={event} />
      <FestivalDetail
        overview={overview}
        saleStart={saleStart}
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
        ticketsChecked={ticketsCheckedAt(item, [...(provenance ?? []), ...fieldChanges])}
        alertsAvailable={notificationDeliveryReady()}
      >
        <EditionHistory entries={history} officialUrl={item.officialUrl} />
      </FestivalDetail>
    </>
  );
}
