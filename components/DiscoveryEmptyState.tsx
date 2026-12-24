"use client";

import { reversedDiscoveryDates } from "@/lib/discovery-dates";
import type { DiscoveryPreferences } from "@/lib/discovery-preferences";
import { useLanguage } from "./LanguageProvider";

type Patch = Partial<DiscoveryPreferences>;
type Step = { label: string; name?: string; patch: Patch };
type Translate = ReturnType<typeof useLanguage>["t"];

/** One removal for each filter that narrows the list. The origin only acts through the distance. */
function filterRemovals(filters: DiscoveryPreferences, locale: string, t: Translate): Step[] {
  const { country, month, genre, maxDistance, dateFrom, dateTo, maxDays } = filters;
  const formatted = (value: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(new Date(value));
  const region = () => new Intl.DisplayNames([locale], { type: "region" }).of(country) || country;
  const distance = Number(maxDistance).toLocaleString(locale);
  const artists = filters.artistSelection?.length ?? 0;
  const removals: [string | false, Patch][] = [
    [country !== "all" && region(), { country: "all" }],
    [month !== "all" && formatted(`2027-${month}`, { month: "long" }), { month: "all" }],
    [genre !== "all" && genre, { genre: "all" }],
    [maxDistance !== "all" && t("withinDistance", { distance }), { maxDistance: "all" }],
    [
      dateFrom && `${t("dateFrom")}: ${formatted(dateFrom, { dateStyle: "medium" })}`,
      { dateFrom: "" },
    ],
    [dateTo && `${t("dateTo")}: ${formatted(dateTo, { dateStyle: "medium" })}`, { dateTo: "" }],
    [maxDays !== "all" && `${t("dateMaxDays")}: ${maxDays}`, { maxDays: "all" }],
    [filters.weekendOnly && t("dateWeekend"), { weekendOnly: false }],
    [filters.announcedOnly && t("onlyAnnouncedActs"), { announcedOnly: false }],
    [filters.ticketsOnly && t("officialTicketsOnly"), { ticketsOnly: false }],
    [artists > 0 && `${t("browseArtists")}: ${artists}`, { artistSelection: [] }],
  ];
  return removals.flatMap(([value, patch]) =>
    value ? [{ label: `${value} ×`, name: t("removeFilter", { name: value }), patch }] : [],
  );
}

/** Explains an empty result list by what is active now and offers to remove only that. */
export function DiscoveryEmptyState({
  filters,
  searchMissed,
  comparing,
  onChange,
}: {
  filters: DiscoveryPreferences;
  /** No festival matches the search text, whatever the other filters are. */
  searchMissed: boolean;
  comparing: boolean;
  onChange: (patch: Patch) => void;
}) {
  const { locale, t } = useLanguage();
  const removeSearch: Step[] = filters.query.trim()
    ? [{ label: t("removeSearchText"), patch: { query: "" } }]
    : [];
  let title = t("noMatches");
  let help = "";
  let steps = removeSearch;
  // Other filters cannot repair an impossible date range or a search text without any match.
  if (reversedDiscoveryDates(filters)) {
    title = t("dateReversed");
    help = t("dateReversedHelp");
    steps = [{ label: t("clearDateRange"), patch: { dateFrom: "", dateTo: "" } }];
  } else if (searchMissed && removeSearch.length > 0) {
    help = t("noSearchMatches");
  } else {
    steps = [...removeSearch, ...filterRemovals(filters, locale, t)];
    if (steps.length > 0) help = t("noDiscoveryMatches");
  }

  return (
    <div className="empty">
      <strong>{title}</strong>
      {help && <p>{help}</p>}
      {steps.length > 0 && (
        <div className="emptyActions">
          {steps.map(({ label, name, patch }) => (
            <button
              type="button"
              className="outlineButton"
              key={label}
              aria-label={name}
              onClick={() => onChange(patch)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {comparing && <p>{t("comparisonPreserved")}</p>}
    </div>
  );
}
