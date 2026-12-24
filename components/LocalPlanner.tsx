"use client";

import { sendProductEvent } from "@/lib/product-events";
import { createContext, useContext, useRef, useState } from "react";
import { useLanguage } from "./LanguageProvider";
import {
  legacyPlannerYear,
  mergePlannerState,
  readEditionAttendance,
  type Attendance,
  type BrowserPlanner,
} from "@/lib/planner-storage";
export type { Attendance };
import { type TripBudget, maxTripBudgets } from "@/lib/trip-budget";
import { type DiscoveryPreferences } from "@/lib/discovery-preferences";
import { favoriteArtistKey, favoriteArtistSlug } from "@/lib/favorite-artists";
import { maxPlaylistArtistPreferences, readPlaylistExclusions } from "@/lib/playlist-selection";
export type PlannerState = BrowserPlanner;
export { emptyPlannerState } from "./useBrowserPlanner";
import { useBrowserPlanner } from "./useBrowserPlanner";
const Context = createContext<
  | (PlannerState & {
      ready: boolean;
      persistence: ReturnType<typeof useBrowserPlanner>["persistence"];
      /** What the browser really holds. It lacks this tab's changes while `unsaved` is true. */
      stored: PlannerState;
      unsaved: boolean;
      toggleFestival: (v: string) => void;
      toggleArtist: (slug: string, legacySlugs: Readonly<Record<string, string>>) => void;
      removeArtistKey: (key: string) => void;
      setTripBudget: (key: string, value?: TripBudget) => Promise<"saved" | "unsaved" | "limit">;
      editionAttendance: (slug: string, year?: number) => Attendance | undefined;
      setEditionAttendance: (
        slug: string,
        year: number | undefined,
        attendance?: Attendance,
      ) => void;
      setPlaylistExclusions: (value: string[]) => void;
      togglePlaylistArtist: (slug: string) => void;
      togglePlaylistFestival: (v: string) => void;
      setSavedFilters: (value: DiscoveryPreferences) => void;
      updateSavedFilters: (patch: Partial<DiscoveryPreferences>) => void;
      replaceFields: (value: Partial<PlannerState>, expected: PlannerState) => void;
      merge: (value: Partial<PlannerState>, expected?: PlannerState) => void;
      restore: (backup: PlannerState, restoreRelatedData: () => void) => Promise<void>;
      clear: (clearRelatedData: () => void) => Promise<void>;
    })
  | null
>(null);
export function LocalPlannerProvider({ children }: { children: React.ReactNode }) {
  const { state, stored, persistence, update, clear, restore } = useBrowserPlanner();
  const [pendingFilters, setPendingFilters] = useState<{
    patch: Partial<DiscoveryPreferences>;
    replacement?: DiscoveryPreferences;
  }>();
  const filterSequence = useRef(0);
  function saveFilters(patch: Partial<DiscoveryPreferences>, replacement?: DiscoveryPreferences) {
    const sequence = ++filterSequence.current;
    // Controlled inputs need their new value before the asynchronous storage lock is acquired.
    setPendingFilters((pending) =>
      replacement
        ? { patch: {}, replacement }
        : { patch: { ...pending?.patch, ...patch }, replacement: pending?.replacement },
    );
    void update((current) => ({
      ...current,
      savedFilters: replacement ?? { ...current.savedFilters, ...patch },
    })).finally(() => {
      if (sequence === filterSequence.current) setPendingFilters(undefined);
    });
  }
  const ready = persistence !== "loading";
  const setSelected = (items: string[], item: string, selected: boolean) =>
    selected ? [...new Set([...items, item])] : items.filter((key) => key !== item);
  const value = {
    ...state,
    savedFilters: pendingFilters
      ? { ...(pendingFilters.replacement ?? state.savedFilters), ...pendingFilters.patch }
      : state.savedFilters,
    ready,
    persistence,
    stored,
    unsaved: state !== stored,
    toggleFestival: (v: string) =>
      void update((s) => ({
        ...s,
        favoriteFestivals: setSelected(
          s.favoriteFestivals,
          v,
          !state.favoriteFestivals.includes(v),
        ),
      })),
    toggleArtist: (slug: string, legacySlugs: Readonly<Record<string, string>>) => {
      const matches = (key: string) => favoriteArtistSlug(key, legacySlugs) === slug;
      const selecting = !state.favoriteArtists.some(matches);
      void update((s) => ({
        ...s,
        favoriteArtists: selecting
          ? s.favoriteArtists.some(matches)
            ? s.favoriteArtists
            : [...s.favoriteArtists, favoriteArtistKey(slug)]
          : s.favoriteArtists.filter((key) => !matches(key)),
      }));
    },
    removeArtistKey: (key: string) =>
      void update((s) => ({
        ...s,
        favoriteArtists: s.favoriteArtists.filter((item) => item !== key),
      })),
    editionAttendance: (slug: string, year?: number) => readEditionAttendance(state, slug, year),
    setEditionAttendance: (slug: string, year: number | undefined, attendance?: Attendance) =>
      void update((current) => {
        if (year === undefined) return current;
        // The original planner already stores the 2027 plan; keep one copy.
        const field = year === legacyPlannerYear ? "attendance" : "seasonAttendance";
        const key = year === legacyPlannerYear ? slug : `${year}:${slug}`;
        const selections: Record<string, Attendance> = { ...current[field] };
        if (attendance) selections[key] = attendance;
        else delete selections[key];
        return { ...current, [field]: selections };
      }),
    setTripBudget: async (key: string, estimate?: TripBudget) => {
      let allowed = true;
      const saved = await update((current) => {
        if (
          estimate &&
          !Object.hasOwn(current.tripBudgets, key) &&
          Object.keys(current.tripBudgets).length >= maxTripBudgets
        ) {
          allowed = false;
          return current;
        }
        const tripBudgets = { ...current.tripBudgets };
        if (estimate) tripBudgets[key] = estimate;
        else delete tripBudgets[key];
        return { ...current, tripBudgets };
      });
      if (!allowed) return "limit";
      return saved ? "saved" : "unsaved";
    },
    setPlaylistExclusions: (value: string[]) => {
      const exclusions = readPlaylistExclusions(value);
      if (!exclusions) return;
      // A selection based on this render only changes the artist memberships it touched.
      const before = new Set(state.playlistExcludedArtists ?? []);
      const after = new Set(exclusions);
      void update((s) => {
        const next = readPlaylistExclusions([
          ...(s.playlistExcludedArtists ?? []).filter(
            (slug) => !before.has(slug) || after.has(slug),
          ),
          ...exclusions.filter((slug) => !before.has(slug)),
        ]);
        return next ? { ...s, playlistExcludedArtists: next } : s;
      });
    },
    togglePlaylistArtist: (slug: string) =>
      void update((s) => {
        const exclusions = readPlaylistExclusions(
          setSelected(
            s.playlistExcludedArtists ?? [],
            slug,
            !state.playlistExcludedArtists?.includes(slug),
          ),
        );
        return exclusions ? { ...s, playlistExcludedArtists: exclusions } : s;
      }),
    togglePlaylistFestival: (v: string) =>
      void update((s) => ({
        ...s,
        playlistFestivals: setSelected(
          s.playlistFestivals,
          v,
          !state.playlistFestivals.includes(v),
        ),
      })),
    setSavedFilters: (savedFilters: DiscoveryPreferences) => saveFilters({}, savedFilters),
    updateSavedFilters: (patch: Partial<DiscoveryPreferences>) => saveFilters(patch),
    replaceFields: (fields: Partial<PlannerState>, expected: PlannerState) =>
      void update((current) => {
        // The selected account document may have been loading while the device was edited.
        const { syncedDocuments, ...selections } = fields;
        const keys = Object.keys(selections) as (keyof PlannerState)[];
        if (keys.some((key) => !Object.is(current[key], expected[key])))
          return mergePlannerState(current, fields, expected);
        return {
          ...current,
          ...selections,
          syncedDocuments: { ...current.syncedDocuments, ...syncedDocuments },
        };
      }),
    merge: (next: Partial<PlannerState>, expected?: PlannerState) =>
      void update((current) => mergePlannerState(current, next, expected)),
    restore: (backup: PlannerState, restoreRelatedData: () => void) =>
      restore((current) => {
        if (Object.keys({ ...backup.tripBudgets, ...current.tripBudgets }).length > maxTripBudgets)
          throw new RangeError("Trip budget limit exceeded");
        const saved = backup.playlistExcludedArtists;
        const newer = current.playlistExcludedArtists;
        const playlistExcludedArtists =
          newer && saved
            ? [...new Set([...newer, ...saved])].slice(0, maxPlaylistArtistPreferences)
            : (newer ?? saved);
        return mergePlannerState(current, { ...backup, playlistExcludedArtists });
      }, restoreRelatedData),
    clear: (clearRelatedData: () => void) => clear(state, clearRelatedData),
  };
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export function useLocalPlanner() {
  const value = useContext(Context);
  if (!value) throw new Error("Missing LocalPlannerProvider");
  return value;
}
/** Announces changes that only this tab keeps, next to the controls that can cause them. */
export function UnsavedPlanNotice() {
  const { unsaved } = useLocalPlanner();
  const { t } = useLanguage();
  return <div role="status">{unsaved ? t("planUnsaved") : ""}</div>;
}
export function FavoriteButton({ value }: { value: string }) {
  const p = useLocalPlanner();
  const { language, t } = useLanguage();
  const selected = p.favoriteFestivals.includes(value);
  const stored = p.stored.favoriteFestivals.includes(value);
  return (
    <button
      className={`favoriteButton${selected ? " selected" : ""}`}
      type="button"
      aria-pressed={selected}
      onClick={() => {
        if (!selected) sendProductEvent("SAVE", language);
        p.toggleFestival(value);
      }}
    >
      {t(selected ? (stored ? "saved" : "savedInTab") : "save")}
    </button>
  );
}

export function ArtistFavoriteButton({
  slug,
  name,
  legacySlugs,
}: {
  slug: string;
  name: string;
  legacySlugs: Readonly<Record<string, string>>;
}) {
  const p = useLocalPlanner();
  const { t } = useLanguage();
  const matches = (key: string) => favoriteArtistSlug(key, legacySlugs) === slug;
  const selected = p.favoriteArtists.some(matches);
  const stored = p.stored.favoriteArtists.some(matches);
  const label = t(selected ? (stored ? "saved" : "savedInTab") : "save");
  return (
    <button
      className={`favoriteButton${selected ? " selected" : ""}`}
      type="button"
      disabled={!p.ready}
      aria-pressed={selected}
      aria-label={label + ": " + name}
      onClick={() => p.toggleArtist(slug, legacySlugs)}
    >
      {label}
    </button>
  );
}
