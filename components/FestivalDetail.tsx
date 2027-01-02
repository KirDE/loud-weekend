"use client";

import type { ReactNode } from "react";
import type { PublicFestivalOverview } from "@/lib/catalog/festival-overviews";
import type { PlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import type { PublicSaleStart } from "@/lib/catalog/sale-start";
import type { DiscoveryLineups } from "@/lib/discovery-sort";
import type {
  Festival,
  PlaylistStatus,
  PublicArrivalFact,
  PublicCampingFact,
} from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { formatFreshnessDate } from "@/lib/freshness-date";
import type { RelatedFestival } from "@/lib/planning";
import Link from "./CatalogLink";
import { CorrectionReportForm } from "./CorrectionReportForm";
import { EditionLifecycleNotice } from "./EditionLifecycleNotice";
import { FestivalHeader } from "./FestivalHeader";
import { FestivalSections } from "./FestivalSections";
import { useLanguage } from "./LanguageProvider";
import { useLocalPlanner } from "./LocalPlanner";
import { OfflineTripDownload } from "./OfflineTrip";
import { RelatedFestivals } from "./PlanningTools";
import { TicketSaleStart } from "./TicketSaleStart";

const editionLinkLabel = {
  en: (year: number) => `All facts and sources for ${year}`,
  de: (year: number) => `Alle Angaben und Quellen zu ${year}`,
  ru: (year: number) => `Все сведения и источники за ${year} год`,
};

export function FestivalDetail({
  item,
  festivals,
  discoveryLineups,
  artistSlugs,
  lineupDayArtistSlugs = [],
  playlist,
  playlistRefreshFailures,
  overview,
  saleStart,
  artistPopularity = {},
  arrivalFacts = [],
  campingFacts = [],
  ticketsChecked,
  alertsAvailable = false,
  children,
}: {
  item: Festival;
  festivals: RelatedFestival[];
  discoveryLineups?: DiscoveryLineups;
  artistSlugs: Readonly<Record<string, string>>;
  lineupDayArtistSlugs?: readonly string[];
  playlist?: PlaylistStatus;
  playlistRefreshFailures?: PlaylistRefreshFailures;
  overview?: PublicFestivalOverview;
  saleStart?: PublicSaleStart;
  arrivalFacts?: readonly PublicArrivalFact[];
  campingFacts?: readonly PublicCampingFact[];
  artistPopularity?: Readonly<Record<string, number | null>>;
  ticketsChecked?: string;
  alertsAvailable?: boolean;
  /** The change history, which follows the sources. */
  children?: ReactNode;
}) {
  const { language, locale, t } = useLanguage();
  const planner = useLocalPlanner();
  const { slug, editionYear, freshness } = item;
  return (
    <div className="detailPage">
      <FestivalHeader
        item={item}
        title={item.name}
        path={`/festivals/${slug}/`}
        back={
          <Link className="back" href="/">
            ← {t("allFestivals")}
          </Link>
        }
        playlist={playlist}
        ticketsChecked={ticketsChecked}
        alertsAvailable={alertsAvailable}
      >
        {!editionOnHiatus(item) && <TicketSaleStart value={saleStart} />}
      </FestivalHeader>
      <EditionLifecycleNotice item={item} />
      <FestivalSections
        item={item}
        artistSlugs={artistSlugs}
        lineupDayArtistSlugs={lineupDayArtistSlugs}
        artistPopularity={artistPopularity}
        legacyFavoriteSlugs={discoveryLineups?.legacyFavoriteSlugs}
        arrivalFacts={arrivalFacts}
        campingFacts={campingFacts}
        overview={overview}
        playlist={playlist}
        playlistRefreshFailures={playlistRefreshFailures}
      >
        {!editionOnHiatus(item) && editionYear && (
          <OfflineTripDownload key={`${slug}:${editionYear}`} slug={slug} year={editionYear} />
        )}
      </FestivalSections>
      <RelatedFestivals
        item={item}
        festivals={festivals}
        discoveryLineups={discoveryLineups}
        favorites={planner.favoriteArtists}
      />
      <section className="sourceNote" aria-labelledby="sources-heading">
        <h2 id="sources-heading">{t("transparency")}</h2>
        <p>
          {freshness?.checkedAt ? (
            <>
              {t("latestSourceCheck")} ·{" "}
              <time dateTime={freshness.checkedAt}>
                {formatFreshnessDate(freshness.checkedAt, locale)}
              </time>
            </>
          ) : (
            t("sourceCheckUnavailable")
          )}
        </p>
        {freshness?.sourceCheckStale && <p>{t("sourceCheckStale")}</p>}
        {freshness?.lastPublishedAt && (
          <p>
            {t("latestCatalogPublication")} ·{" "}
            <time dateTime={freshness.lastPublishedAt}>
              {formatFreshnessDate(freshness.lastPublishedAt, locale)}
            </time>
          </p>
        )}
        <p>{item.sourceDeprecated ? t("sourceDeprecatedHelp") : t("sourceText")}</p>
        <p>
          <a href={item.officialUrl} target="_blank" rel="noreferrer">
            {t("primarySource")}
          </a>
        </p>
        {editionYear !== undefined && (
          <p>
            <Link href={`/festivals/${slug}/${editionYear}/`}>
              {editionLinkLabel[language](editionYear)}
            </Link>
          </p>
        )}
      </section>
      {children}
      {editionYear !== undefined && (
        <CorrectionReportForm identity={{ target: "edition", slug, year: editionYear }} />
      )}
    </div>
  );
}
