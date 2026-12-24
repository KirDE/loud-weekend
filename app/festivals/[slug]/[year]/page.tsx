import type { Metadata } from "next";
import type { Language } from "@/components/LanguageProvider";
import { socialPreviewMetadata } from "@/lib/social-preview";
import { EditionHistory } from "@/components/EditionHistory";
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
import {
  canonicalPath,
  festivalDescription,
  festivalMusicEvent,
  localizedAlternates,
} from "@/lib/seo";
import { readFestivalOverview } from "@/lib/catalog/festival-overviews";
import { lineupDayProfileSlugs, lineupProfiles } from "@/lib/festival-lineup";

type Params = Promise<{ slug: string; year: string; lang?: Language }>;

export const dynamic = "force-dynamic";
export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { slug, year } = await params;
  if (parseSeasonYear(year) === undefined) return {};
  const { editions } = await getCatalog();
  const edition = editions.find((item) => item.slug === slug && item.editionYear === Number(year));
  if (!edition || !publicSeasonEditions([edition]).length) return {};
  const canonical = canonicalPath(`/festivals/${edition.slug}/${edition.editionYear}`);
  return {
    ...socialPreviewMetadata(
      { kind: "festivals", name: edition.name, slug: edition.slug, year: edition.editionYear },
      canonical,
    ),
    title: `${edition.name} ${edition.editionYear}`,
    description: festivalDescription(edition),
    alternates: { canonical, languages: localizedAlternates(canonical) },
  };
}

export default async function FestivalEditionPage({ params }: { params: Params }) {
  const { slug, year: rawYear, lang: language } = await params;
  const { editions, artists, pastArtists, editionPlaylists } = await getCatalog();
  const item = editions.find(
    (edition) => edition.slug === slug && edition.editionYear === parseSeasonYear(rawYear),
  );
  if (!item || !publicSeasonEditions([item]).length) notFound();
  const publishable = item.recordState === "current" && !editionOnHiatus(item);
  const [history, fieldChanges, arrivalFacts, campingFacts, overview, playlistRefreshFailures] =
    await Promise.all([
      item.editionYear === undefined
        ? []
        : readEditionHistory(db, item.slug, item.editionYear, item.officialUrl),
      readFieldChanges(db, item.slug, item.editionYear),
      readArrivalFacts(db, item),
      publishable ? readCampingFacts(db, item) : [],
      publishable ? readFestivalOverview(db, item) : undefined,
      publishable ? getPlaylistRefreshFailures(item.slug, item.editionYear, db) : undefined,
    ]);
  const event = festivalMusicEvent(item, language, `/festivals/${item.slug}/${item.editionYear}`);
  const artistSlugs = Object.fromEntries(
    lineupProfiles(item, [...artists, ...pastArtists]).map(({ name, slug }) => [name, slug]),
  );
  return (
    <>
      {event && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(event).replace(/</g, "\\u003c") }}
        />
      )}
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
        playlist={
          publishable ? editionPlaylists[editionKey(item.slug, item.editionYear)] : undefined
        }
        playlistRefreshFailures={playlistRefreshFailures}
        lineupDayArtistSlugs={lineupDayProfileSlugs(item.lineupDays, artists)}
      />
      <EditionHistory entries={history} officialUrl={item.officialUrl} />
    </>
  );
}
