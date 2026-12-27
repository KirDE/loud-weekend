import type { Metadata } from "next";
import { socialPreviewMetadata } from "@/lib/social-preview";
import { EditionHistory } from "@/components/EditionHistory";
import { StructuredData } from "@/components/StructuredData";
import { db } from "@/lib/db";
import { readEditionHistory } from "@/lib/catalog/public-history";
import { notFound } from "next/navigation";
import { FestivalEditionContent } from "@/components/PublicCatalogPages";
import { readArrivalFacts } from "@/lib/catalog/arrival-facts";
import { readCampingFacts } from "@/lib/catalog/camping-facts";
import { readFieldChanges } from "@/lib/catalog/field-changes";
import { editionKey } from "@/lib/catalog/freshness";
import { getPlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { getCatalog } from "@/lib/catalog/repository";
import { parseSeasonYear, publicSeasonEditions } from "@/lib/catalog/seasons";
import { requestLanguage } from "@/lib/request-language";
import { canonicalPath, festivalDescription, festivalMusicEvent } from "@/lib/seo";
import { readFestivalOverview } from "@/lib/catalog/festival-overviews";
import { readSaleStart } from "@/lib/catalog/sale-start";
import { lineupDayProfileSlugs, lineupProfiles } from "@/lib/festival-lineup";

type Params = Promise<{ slug: string; year: string }>;

export const dynamic = "force-dynamic";
export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { slug, year } = await params;
  if (parseSeasonYear(year) === undefined) return {};
  const [language, { editions }] = await Promise.all([requestLanguage(), getCatalog()]);
  const edition = editions.find((item) => item.slug === slug && item.editionYear === Number(year));
  if (!edition || !publicSeasonEditions([edition]).length) return {};
  const canonical = canonicalPath(`/festivals/${edition.slug}/${edition.editionYear}`);
  return {
    ...socialPreviewMetadata(
      { kind: "festivals", name: edition.name, slug: edition.slug, year: edition.editionYear },
      canonical,
      language,
    ),
    title: `${edition.name} ${edition.editionYear}`,
    description: festivalDescription(edition, language),
    alternates: { canonical },
  };
}

export default async function FestivalEditionPage({ params }: { params: Params }) {
  const { slug, year: rawYear } = await params;
  const { editions, artists, pastArtists, editionPlaylists } = await getCatalog();
  const item = editions.find(
    (edition) => edition.slug === slug && edition.editionYear === parseSeasonYear(rawYear),
  );
  if (!item || !publicSeasonEditions([item]).length) notFound();
  const publishable = item.recordState === "current" && !editionOnHiatus(item);
  const [
    history,
    fieldChanges,
    arrivalFacts,
    campingFacts,
    overview,
    saleStart,
    playlistRefreshFailures,
  ] = await Promise.all([
    item.editionYear === undefined
      ? []
      : readEditionHistory(db, item.slug, item.editionYear, item.officialUrl),
    readFieldChanges(db, item.slug, item.editionYear),
    readArrivalFacts(db, item),
    publishable ? readCampingFacts(db, item) : [],
    publishable ? readFestivalOverview(db, item) : undefined,
    publishable ? readSaleStart(db, item) : undefined,
    publishable ? getPlaylistRefreshFailures(item.slug, item.editionYear, db) : undefined,
  ]);
  const event = festivalMusicEvent(
    item,
    await requestLanguage(),
    `/festivals/${item.slug}/${item.editionYear}`,
  );
  const artistSlugs = Object.fromEntries(
    lineupProfiles(item, [...artists, ...pastArtists]).map(({ name, slug }) => [name, slug]),
  );
  return (
    <>
      <StructuredData data={event} />
      <FestivalEditionContent
        item={item}
        hasCurrentEdition={editions.some(
          (other) => other.slug === item.slug && other.recordState === "current",
        )}
        arrivalFacts={arrivalFacts}
        campingFacts={campingFacts}
        fieldChanges={fieldChanges}
        artistSlugs={artistSlugs}
        overview={overview}
        saleStart={saleStart}
        playlist={editionPlaylists[editionKey(item.slug, item.editionYear)]}
        playlistRefreshFailures={playlistRefreshFailures}
        lineupDayArtistSlugs={lineupDayProfileSlugs(item.lineupDays, artists)}
      />
      <EditionHistory entries={history} officialUrl={item.officialUrl} />
    </>
  );
}
