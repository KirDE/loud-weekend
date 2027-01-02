"use client";

import { sendProductEvent } from "@/lib/product-events";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { presentArtistSlugs } from "@/lib/favorite-artists";
import type { Festival } from "@/lib/domain/festival";
import { FestivalLocationMap } from "./FestivalLocationMap";
import { FestivalCard } from "./FestivalCard";
import { useLanguage, type Language } from "./LanguageProvider";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import {
  discoverySorts,
  sortDiscoveryFestivals,
  type DiscoveryLineups,
  type DiscoverySort,
} from "@/lib/discovery-sort";
import { DiscoveryShare } from "./DiscoveryShare";
import {
  discoveryFromQuery,
  removeDiscoveryQuery,
  shareableFavoriteSlugs,
} from "@/lib/discovery-share";
import { DiscoveryEmptyState } from "./DiscoveryEmptyState";
import { DiscoveryFilterPanel } from "./DiscoveryFilterPanel";
import { FilterResultStatus } from "./FilterResultStatus";
import { datesFromQuery, matchesDiscoveryDates, removeDateQuery } from "@/lib/discovery-dates";
import { FestivalComparison } from "./FestivalComparison";
import { UnsavedPlanNotice, useLocalPlanner } from "./LocalPlanner";
import { hasAvailableTickets } from "@/lib/tickets";
import { festivalNoun } from "@/lib/festival-count";
import {
  distanceKm,
  festivalGenres,
  festivalMatchesDiscoveryFilters,
} from "@/lib/festival-discovery";
import {
  availableFestivalMonths,
  festivalEnded,
  festivalOverlapsMonth,
} from "@/lib/festival-dates";
import { hasAnnouncedLineup } from "@/lib/festival-lineup";
import { festivalArtistMatch, matchesArtistMode } from "@/lib/discovery-artists";
import { DiscoveryArtistPicker } from "./DiscoveryArtistPicker";
import { DiscoverySearch } from "./DiscoverySearch";
import { OmittedFestivals } from "./OmittedFestivals";
import { useKeptResults } from "./useKeptResults";
import { useToday } from "./Today";
import {
  discoveryFestivalSearchIndex,
  matchingDiscoveryFestivalSlugs,
  type SuggestionArtist,
} from "@/lib/discovery-suggestions";
import {
  defaultDiscoveryPreferences,
  discoveryOrigins as origins,
  isDefaultDiscovery,
  readDiscoveryPreferences,
  type DiscoveryPreferences,
} from "@/lib/discovery-preferences";

const RESULT_BATCH_SIZE = 48;

export function FestivalExplorer({
  festivals,
  discoveryLineups,
  matchingArtists,
  suggestionArtists,
}: {
  festivals: Festival[];
  discoveryLineups?: DiscoveryLineups;
  matchingArtists?: readonly SuggestionArtist[];
  suggestionArtists?: readonly SuggestionArtist[];
}) {
  const { language, locale, t } = useLanguage();
  const today = useToday();
  const planner = useLocalPlanner();
  const filtersReady = planner.ready;
  const queryParams = useSearchParams();
  const linkKey = queryParams?.toString() ?? "";
  const shared = useMemo(
    () => (queryParams ? discoveryFromQuery(queryParams, discoveryLineups) : null),
    [queryParams, discoveryLineups],
  );
  const linkedDates = useMemo(
    () => (!shared && queryParams ? datesFromQuery(queryParams) : null),
    [queryParams, shared],
  );
  const isLinked = Boolean(shared || linkedDates);
  const [draft, setDraft] = useState<{ key: string; patch: Partial<DiscoveryPreferences> }>();
  // Linked filters are temporary. History restores the URL's snapshot rather
  // than edits that were never saved or written into that URL.
  if (draft && draft.key !== linkKey) setDraft(undefined);
  const activeFilters = useMemo(() => {
    if (!shared && !linkedDates) return planner.savedFilters;
    const baseline = shared?.filters ?? { ...planner.savedFilters, ...linkedDates };
    return draft?.key === linkKey ? { ...baseline, ...draft.patch } : baseline;
  }, [shared, linkedDates, draft, linkKey, planner.savedFilters]);
  const {
    query,
    country,
    announcedOnly,
    month,
    ticketsOnly,
    genre,
    origin,
    customOrigin,
    maxDistance,
    sort,
  } = activeFilters;
  // A saved filter can still name a record that was joined into another artist.
  const artistSelection = useMemo(
    () =>
      matchingArtists
        ? presentArtistSlugs(
            activeFilters.artistSelection ?? [],
            discoveryLineups?.legacyFavoriteSlugs ?? {},
          )
        : [],
    [matchingArtists, activeFilters.artistSelection, discoveryLineups],
  );
  const artistMatch = activeFilters.artistMatch ?? "all";
  const shownFilters = { ...activeFilters, artistSelection };
  // Filled after hydration: screen readers announce changes to a live region, not its first content.
  const missingArtists =
    filtersReady && matchingArtists && shared ? shared.missingArtists.length : 0;
  const dateFilters = activeFilters;
  const favoriteKeys = shared?.favorites ?? planner.favoriteArtists;
  const shareFavorites = useMemo(
    () => shareableFavoriteSlugs(favoriteKeys, discoveryLineups),
    [favoriteKeys, discoveryLineups],
  );
  const [filterChange, setFilterChange] = useState(0);
  const updateFilters = (patch: Partial<DiscoveryPreferences>) => {
    // Another order keeps the same results.
    if (!("sort" in patch)) setFilterChange((change) => change + 1);
    if (!isLinked) {
      planner.updateSavedFilters(patch);
      return;
    }
    setDraft((current) => ({
      key: linkKey,
      patch: { ...(current?.key === linkKey ? current.patch : {}), ...patch },
    }));
  };
  const searchRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const nextFocusIndex = useRef<number | null>(null);
  const resultMetaRef = useRef<HTMLDivElement>(null);
  const { selected, setSelected, expanded, setExpanded } = useKeptResults(festivals);
  const showMore = {
    en: "Show more festivals",
    de: "Mehr Festivals anzeigen",
    ru: "Показать ещё фестивали",
  }[language];
  const [comparisonStatus, setComparisonStatus] = useState<{
    language: Language;
    key: "comparisonSelected" | "comparisonRemoved" | "comparisonLimit";
    values: Record<string, string | number>;
  }>();
  // Changing the language is not a comparison event: clear the message so it is not announced again.
  if (comparisonStatus && comparisonStatus.language !== language) setComparisonStatus(undefined);
  const displayNames = useMemo(() => new Intl.DisplayNames([locale], { type: "region" }), [locale]);
  const countries = useMemo(
    () =>
      Array.from(
        new Set([
          ...festivals.map((item) => item.countryCode),
          ...(country === "all" ? [] : [country]),
        ]),
      ).sort((a, b) => (displayNames.of(a) || a).localeCompare(displayNames.of(b) || b, locale)),
    [festivals, country, displayNames, locale],
  );
  const months = useMemo(() => {
    const available = availableFestivalMonths(festivals);
    // Keep a restored choice visible on country/month subsets with no matching
    // event, so the controlled select never disguises an active month filter.
    return /^(0[1-9]|1[0-2])$/.test(month)
      ? [...new Set([...available, Number(month)])].sort((a, b) => a - b)
      : available;
  }, [festivals, month]);
  const genres = useMemo(() => {
    const available = festivalGenres(festivals);
    return genre === "all" || available.includes(genre) ? available : [...available, genre].sort();
  }, [festivals, genre]);
  const originCoordinates = customOrigin ?? origins[origin].coordinates;
  const originLabel = customOrigin
    ? `${customOrigin.name}, ${displayNames.of(customOrigin.countryCode)}`
    : t(`origin_${origin}`);
  const distanceActive = maxDistance !== "all" || sort === "distance";
  const distanceLabel = ({ coordinates }: Festival) =>
    coordinates
      ? t("straightLineDistance", {
          distance: distanceKm(originCoordinates, coordinates).toLocaleString(locale),
          origin: originLabel,
        })
      : t("distanceUnavailable");
  const searchIndex = useMemo(
    () => discoveryFestivalSearchIndex(festivals, suggestionArtists ?? [], discoveryLineups),
    [festivals, suggestionArtists, discoveryLineups],
  );
  const textMatches = useMemo(
    () => matchingDiscoveryFestivalSlugs(query, searchIndex),
    [query, searchIndex],
  );
  const inAnyGenre = useMemo(
    () =>
      festivals.filter((item) => {
        return (
          textMatches.has(item.slug) &&
          (country === "all" || item.countryCode === country) &&
          (!announcedOnly || (!editionOnHiatus(item) && hasAnnouncedLineup(item))) &&
          (month === "all" || festivalOverlapsMonth(item, Number(month))) &&
          (!ticketsOnly || hasAvailableTickets(item)) &&
          matchesDiscoveryDates(item, dateFilters)
        );
      }),
    [festivals, textMatches, country, announcedOnly, month, ticketsOnly, dateFilters],
  );
  const atAnyDistance = useMemo(
    () =>
      inAnyGenre.filter((item) =>
        festivalMatchesDiscoveryFilters(item, { genre: genre === "all" ? undefined : genre }),
      ),
    [inAnyGenre, genre],
  );
  const distanceLimit = useMemo(
    () => ({
      origin: originCoordinates,
      maxDistanceKm: maxDistance === "all" ? undefined : Number(maxDistance),
    }),
    [originCoordinates, maxDistance],
  );
  const filtered = useMemo(
    () => atAnyDistance.filter((item) => festivalMatchesDiscoveryFilters(item, distanceLimit)),
    [atAnyDistance, distanceLimit],
  );
  const matchesArtists = (item: Festival) =>
    matchesArtistMode(
      festivalArtistMatch(item, artistSelection, discoveryLineups),
      artistSelection.length,
      artistMatch,
    );
  // Also when the distance is unknown: the distance list only names festivals of the chosen genre.
  const withoutGenre =
    genre === "all"
      ? []
      : inAnyGenre.filter(
          (item) =>
            !item.genres.length &&
            (!item.coordinates || festivalMatchesDiscoveryFilters(item, distanceLimit)) &&
            matchesArtists(item),
        );
  const withoutDistance =
    maxDistance === "all"
      ? []
      : atAnyDistance.filter((item) => !item.coordinates && matchesArtists(item));
  const artistMatches = useMemo(
    () =>
      new Map(
        filtered.map((festival) => [
          festival.slug,
          festivalArtistMatch(festival, artistSelection, discoveryLineups),
        ]),
      ),
    [filtered, artistSelection, discoveryLineups],
  );
  const withoutRoster =
    artistSelection.length > 0
      ? [...artistMatches.values()].filter((match) => !match.known).length
      : 0;
  const artistNames = useMemo(
    () => new Map(matchingArtists?.map(({ slug, name }) => [slug, name])),
    [matchingArtists],
  );
  const visible = useMemo(() => {
    const candidates = filtered.filter((festival) =>
      matchesArtistMode(artistMatches.get(festival.slug)!, artistSelection.length, artistMatch),
    );
    return sortDiscoveryFestivals(candidates, sort, {
      locale,
      origin: originCoordinates,
      favorites: favoriteKeys,
      lineups: discoveryLineups,
    }).sort(
      (a, b) =>
        Number(festivalEnded(a, today)) - Number(festivalEnded(b, today)) ||
        artistMatches.get(b.slug)!.matched.length - artistMatches.get(a.slug)!.matched.length,
    );
  }, [
    filtered,
    artistMatches,
    artistSelection.length,
    artistMatch,
    sort,
    locale,
    originCoordinates,
    favoriteKeys,
    discoveryLineups,
    today,
  ]);
  const filterKey = JSON.stringify(readDiscoveryPreferences(activeFilters));
  // Changed filters start with the first batch. Saved filters load late, so a kept list waits for them.
  if (filtersReady && expanded && expanded.filters !== filterKey) setExpanded(undefined);
  const cardLimit = expanded?.filters === filterKey ? expanded.limit : RESULT_BATCH_SIZE;
  const shownCount = Math.min(cardLimit, visible.length);
  const moreCount = Math.min(RESULT_BATCH_SIZE, visible.length - shownCount);
  useEffect(() => {
    if (nextFocusIndex.current === null) return;
    gridRef.current?.children[nextFocusIndex.current]
      ?.querySelector<HTMLAnchorElement>("a")
      ?.focus();
    nextFocusIndex.current = null;
  }, [cardLimit]);
  const revealNextResults = () => {
    nextFocusIndex.current = shownCount;
    setExpanded({ filters: filterKey, limit: shownCount + moreCount });
  };
  const compared = festivals.filter((item) => selected.includes(item.slug));
  const toggleSelected = (item: Festival) => {
    if (!selected.includes(item.slug) && selected.length < 3) sendProductEvent("COMPARE", language);
    setSelected((current) => {
      if (current.includes(item.slug)) {
        const next = current.filter((value) => value !== item.slug);
        setComparisonStatus({
          language,
          key: "comparisonRemoved",
          values: { festival: item.name, count: next.length },
        });
        return next;
      }
      if (current.length >= 3) {
        setComparisonStatus({ language, key: "comparisonLimit", values: { festival: item.name } });
        return current;
      }
      const next = [...current, item.slug];
      setComparisonStatus({
        language,
        key: "comparisonSelected",
        values: { festival: item.name, count: next.length },
      });
      return next;
    });
  };

  const clearFilters = () => {
    setFilterChange((change) => change + 1);
    if (isLinked) {
      const url = new URL(window.location.href);
      if (shared) removeDiscoveryQuery(url);
      else removeDateQuery(url);
      setDraft(undefined);
      window.history.pushState(null, "", url);
    } else {
      planner.setSavedFilters(defaultDiscoveryPreferences);
    }
    searchRef.current?.focus();
  };

  return (
    <section className="explorer">
      <div className="filterBar">
        <DiscoverySearch
          query={query}
          ready={filtersReady}
          festivals={festivals}
          artists={suggestionArtists}
          inputRef={searchRef}
          onChange={(query) => updateFilters({ query })}
          onSubmit={() => sendProductEvent("SEARCH_SUBMIT", language)}
        />
        <select
          aria-label={t("filterMonth")}
          value={month}
          onChange={(event) => {
            updateFilters({ month: event.target.value });
            sendProductEvent("FILTER_USED", language);
          }}
        >
          <option value="all">{t("allMonths")}</option>
          {months.map((value) => (
            <option key={value} value={String(value).padStart(2, "0")}>
              {new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(
                new Date(Date.UTC(2027, value - 1, 1)),
              )}
            </option>
          ))}
        </select>
        <select
          aria-label={t("filterCountry")}
          value={country}
          onChange={(event) => {
            updateFilters({ country: event.target.value });
            sendProductEvent("FILTER_USED", language);
          }}
        >
          <option value="all">{t("allCountries")}</option>
          {countries.map((value) => (
            <option value={value} key={value}>
              {displayNames.of(value) || value}
            </option>
          ))}
        </select>
        <select
          aria-label={t("filterGenre")}
          value={genre}
          onChange={(event) => {
            updateFilters({ genre: event.target.value });
            sendProductEvent("FILTER_USED", language);
          }}
        >
          <option value="all">{t("allGenres")}</option>
          {genres.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
        <DiscoveryFilterPanel
          filters={shownFilters}
          originLabel={originLabel}
          change={filterChange}
          count={visible.length}
          onChange={updateFilters}
          onClear={clearFilters}
        >
          {matchingArtists && (
            <DiscoveryArtistPicker
              artists={matchingArtists}
              selected={artistSelection}
              mode={artistMatch}
              favorites={new Set(shareableFavoriteSlugs(planner.favoriteArtists, discoveryLineups))}
              onChange={(artistSelection, artistMatch) =>
                updateFilters({ artistSelection, artistMatch })
              }
            />
          )}
          <DiscoveryShare filters={shownFilters} favorites={shareFavorites} />
        </DiscoveryFilterPanel>
        {(isLinked || !isDefaultDiscovery(shownFilters)) && (
          <button
            type="button"
            className="clearFilters"
            onClick={clearFilters}
            disabled={!filtersReady}
          >
            {t("clearAllFilters")}
          </button>
        )}
        <FilterResultStatus change={filterChange} count={visible.length} />
      </div>
      <p className="srOnly" role="status" aria-live="polite" aria-atomic="true">
        {comparisonStatus && t(comparisonStatus.key, comparisonStatus.values)}
      </p>
      {compared.length > 0 && (
        <div className="compareTray">
          <div className="compareHeading">
            <strong>
              {t("compare")} ({compared.length}/3)
            </strong>
            {compared.map((item) => (
              <button
                aria-label={t("removeFestivalComparison", { festival: item.name })}
                onClick={() => toggleSelected(item)}
                key={item.slug}
              >
                {item.name} <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
          {compared.length < 2 ? (
            <p className="compareHint">{t("comparisonInstructions")}</p>
          ) : (
            <FestivalComparison
              festivals={compared}
              origin={originCoordinates}
              originLabel={originLabel}
              lineups={discoveryLineups}
              favorites={favoriteKeys}
            />
          )}
        </div>
      )}
      <div className="resultTools">
        <div className="resultMeta" ref={resultMetaRef} tabIndex={-1}>
          <span>
            {shownCount < visible.length && `${shownCount} / `}
            {visible.length} {festivalNoun(language, visible.length)}
          </span>
        </div>
        <label className="discoveryOrder">
          <span className="srOnly">{t("discoverySort")}</span>
          <select
            value={sort}
            disabled={!filtersReady}
            onChange={(event) => updateFilters({ sort: event.target.value as DiscoverySort })}
          >
            {discoverySorts.map((value) => (
              <option key={value} value={value}>
                {t(`discoverySort_${value}`)}
              </option>
            ))}
          </select>
        </label>
        <FestivalLocationMap festivals={visible} optIn />
        <UnsavedPlanNotice />
      </div>
      <div aria-live="polite">
        {missingArtists > 0 && (
          <p className="compareHint">{t("sharedArtistsMissing", { count: missingArtists })}</p>
        )}
      </div>
      {withoutRoster > 0 && (
        <p className="compareHint">{t("artistMatchesUnknown", { count: withoutRoster })}</p>
      )}
      <OmittedFestivals reason="genreUnknown" festivals={withoutGenre} />
      <OmittedFestivals reason="distanceUnknown" festivals={withoutDistance} />
      <div className="festivalGrid" ref={gridRef}>
        {visible.slice(0, shownCount).map((item) => {
          const isSelected = selected.includes(item.slug);
          return (
            <FestivalCard
              key={item.slug}
              item={item}
              distance={distanceActive ? distanceLabel(item) : undefined}
              matchedArtists={
                artistSelection.length
                  ? artistMatches
                      .get(item.slug)!
                      .matched.map((slug) => artistNames.get(slug) ?? slug)
                  : undefined
              }
              compared={isSelected}
              compareDisabled={!isSelected && selected.length >= 3}
              onCompare={() => toggleSelected(item)}
            />
          );
        })}
      </div>
      {moreCount > 0 && (
        <div className="moreFestivalResults">
          <button type="button" className="outlineButton" onClick={revealNextResults}>
            {showMore} ({moreCount})
          </button>
        </div>
      )}
      {!visible.length && (
        <DiscoveryEmptyState
          filters={shownFilters}
          searchMissed={textMatches.size === 0}
          comparing={compared.length > 0}
          onChange={(patch) => {
            // The pressed button disappears. Keep the keyboard position where the change shows.
            ("query" in patch ? searchRef : resultMetaRef).current?.focus();
            updateFilters(patch);
          }}
        />
      )}
    </section>
  );
}
