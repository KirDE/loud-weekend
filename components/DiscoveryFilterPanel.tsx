"use client";

import { useId, useRef, type ReactNode } from "react";
import {
  activePanelFilters,
  discoveryDistances,
  discoveryOrigins,
  type DiscoveryPreferences,
} from "@/lib/discovery-preferences";
import { festivalNoun } from "@/lib/festival-count";
import { sendProductEvent } from "@/lib/product-events";
import { DiscoveryDateFilters } from "./DiscoveryDateFilters";
import { FilterResultStatus } from "./FilterResultStatus";
import { useLanguage } from "./LanguageProvider";
import { OriginSearch } from "./OriginSearch";

/** The button "More filters" and its dialog with every filter that has no place in the filter row. */
export function DiscoveryFilterPanel({
  filters,
  originLabel,
  change,
  count,
  onChange,
  onClear,
  children,
}: {
  filters: DiscoveryPreferences;
  originLabel: string;
  /** Counts the filter changes on this page, see FilterResultStatus. */
  change: number;
  /** The number of festivals that match now. */
  count: number;
  onChange: (patch: Partial<DiscoveryPreferences>) => void;
  onClear: () => void;
  /** Filters that need more of the catalogue than their own value. */
  children: ReactNode;
}) {
  const { language, locale, t } = useLanguage();
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const { origin, customOrigin } = filters;
  const active = activePanelFilters(filters);
  const use = (patch: Partial<DiscoveryPreferences>) => {
    onChange(patch);
    sendProductEvent("FILTER_USED", language);
  };

  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-haspopup="dialog"
        aria-label={active ? t("moreFiltersActive", { count: active }) : undefined}
        onClick={() => dialog.current?.showModal()}
      >
        {t("moreFilters")}
        {active > 0 && ` (${active})`}
      </button>
      <dialog
        ref={dialog}
        className="filterPanel"
        aria-labelledby={title}
        closedby="any"
        onClose={() => trigger.current?.focus()}
      >
        <header>
          <h2 id={title}>{t("moreFilters")}</h2>
          <button
            type="button"
            aria-label={t("closeFilters")}
            onClick={() => dialog.current?.close()}
          >
            <span aria-hidden="true">✕</span>
          </button>
        </header>
        <div className="filterPanelContent">
          <DiscoveryDateFilters filters={filters} onChange={onChange} />
          <label>
            <input
              type="checkbox"
              checked={filters.announcedOnly}
              onChange={(event) => use({ announcedOnly: event.target.checked })}
            />
            {t("onlyAnnouncedActs")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={filters.ticketsOnly}
              onChange={(event) => use({ ticketsOnly: event.target.checked })}
            />
            {t("officialTicketsOnly")}
          </label>
          <label>
            {t("filterOrigin")}
            <select
              title={t("fromOrigin", { origin: originLabel })}
              value={customOrigin ? "custom" : origin}
              onChange={(event) => {
                if (event.target.value !== "custom")
                  use({
                    origin: event.target.value as DiscoveryPreferences["origin"],
                    customOrigin: undefined,
                  });
              }}
            >
              {customOrigin && (
                <option value="custom">{t("fromOrigin", { origin: originLabel })}</option>
              )}
              {(Object.keys(discoveryOrigins) as DiscoveryPreferences["origin"][]).map((value) => (
                <option key={value} value={value}>
                  {t("fromOrigin", { origin: t(`origin_${value}`) })}
                </option>
              ))}
            </select>
          </label>
          <OriginSearch
            activeCustomOriginLabel={customOrigin ? originLabel : undefined}
            onPick={(customOrigin) => onChange({ customOrigin })}
          />
          <label>
            {t("filterDistance")}
            <select
              value={filters.maxDistance}
              onChange={(event) => use({ maxDistance: event.target.value })}
            >
              <option value="all">{t("anyDistance")}</option>
              {discoveryDistances.map((value) => (
                <option key={value} value={value}>
                  {t("withinDistance", { distance: Number(value).toLocaleString(locale) })}
                </option>
              ))}
            </select>
          </label>
          {children}
        </div>
        <footer>
          <button type="button" onClick={onClear}>
            {t("clearAllFilters")}
          </button>
          <button type="button" className="primaryButton" onClick={() => dialog.current?.close()}>
            {t("showFilterResults", { festivals: `${count} ${festivalNoun(language, count)}` })}
          </button>
        </footer>
        {/* Screen readers ignore the page behind an open dialog, also its message about the results. */}
        <FilterResultStatus change={change} count={count} />
      </dialog>
    </>
  );
}
