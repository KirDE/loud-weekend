"use client";

import Link from "next/link";
import { sharedSeasonYear } from "@/lib/catalog/seasons";
import type { SuggestionArtist } from "@/lib/discovery-suggestions";
import type { DiscoveryLineups } from "@/lib/discovery-sort";
import type { CatalogFreshness } from "@/lib/domain/freshness";
import type { Festival } from "@/lib/domain/festival";
import { SeasonNavigation } from "./SeasonNavigation";
import { FestivalExplorer } from "./FestivalExplorer";
import { useLanguage } from "./LanguageProvider";
import { countedNoun, festivalNoun } from "@/lib/festival-count";
import { hasAnnouncedLineup } from "@/lib/festival-lineup";
import { formatFreshnessDate } from "@/lib/freshness-date";

const seasonEyebrow = {
  en: (year?: number) => (year ? `THE ${year} EUROPEAN SEASON` : "EUROPEAN FESTIVALS"),
  de: (year?: number) => (year ? `DIE EUROPÄISCHE SAISON ${year}` : "EUROPÄISCHE FESTIVALS"),
  ru: (year?: number) => (year ? `ЕВРОПЕЙСКИЙ СЕЗОН ${year}` : "ЕВРОПЕЙСКИЕ ФЕСТИВАЛИ"),
};

export function HomeContent({
  festivals,
  years,
  freshness,
  discoveryLineups,
  matchingArtists,
  suggestionArtists,
}: {
  festivals: Festival[];
  years: readonly number[];
  freshness: CatalogFreshness;
  discoveryLineups?: DiscoveryLineups;
  matchingArtists?: readonly SuggestionArtist[];
  suggestionArtists?: readonly SuggestionArtist[];
}) {
  const { t, language, locale } = useLanguage();
  const announced = festivals.filter(hasAnnouncedLineup).length;
  const countries = new Set(festivals.map((item) => item.countryCode)).size;
  return (
    <>
      <section className="hero">
        <div className="eyebrow">{seasonEyebrow[language](sharedSeasonYear(festivals))}</div>
        <h1>
          {t("heroFirst")}
          <br />
          {t("heroSecond")}
        </h1>
        <p className="heroText">{t("heroText")}</p>
        <div className="heroStats">
          <span>
            <strong>{festivals.length}</strong> {festivalNoun(language, festivals.length)}
          </span>
          <span>
            <strong>{announced}</strong> {t("withActs")}
          </span>
          <span>
            <strong>{countries}</strong> {countedNoun(language, countries, "country")}
          </span>
        </div>
        <SeasonNavigation years={years} />
      </section>
      <FestivalExplorer
        festivals={festivals}
        discoveryLineups={discoveryLineups}
        matchingArtists={matchingArtists}
        suggestionArtists={suggestionArtists}
      />
      <p className="dataQualityLink">
        {freshness.checkedAt ? (
          <>
            {t("latestSourceCheck")} ·{" "}
            <time dateTime={freshness.checkedAt}>
              {formatFreshnessDate(freshness.checkedAt, locale)}
            </time>
          </>
        ) : (
          t("sourceCheckUnavailable")
        )}
        {freshness.lastPublishedAt && (
          <>
            {" "}
            · {t("latestCatalogPublication")} ·{" "}
            <time dateTime={freshness.lastPublishedAt}>
              {formatFreshnessDate(freshness.lastPublishedAt, locale)}
            </time>
          </>
        )}
        <br />
        <Link className="textLink" href="/data-quality/">
          {t("dataQuality")}
        </Link>
      </p>
    </>
  );
}
