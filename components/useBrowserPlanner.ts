"use client";

import { useEffect, useRef, useState } from "react";
import { defaultDiscoveryPreferences } from "@/lib/discovery-preferences";
import {
  plannerStorageKey,
  readBrowserPlanner,
  rebaseBrowserPlanner,
  reusePlannerFields,
  saveBrowserPlanner,
  type BrowserPlanner,
} from "@/lib/planner-storage";

export const emptyPlannerState: BrowserPlanner = {
  favoriteFestivals: [],
  favoriteArtists: [],
  attendance: {},
  seasonAttendance: undefined,
  tripBudgets: {},
  playlistFestivals: [],
  playlistExcludedArtists: undefined,
  savedFilters: defaultDiscoveryPreferences,
};
const browserStorage = () => window.localStorage;
type Persistence = "loading" | "available" | "unreadable" | "unsaved";
type Update = (state: BrowserPlanner) => BrowserPlanner;

export function useBrowserPlanner() {
  const [state, setState] = useState(emptyPlannerState);
  const [stored, setStored] = useState(emptyPlannerState);
  const [persistence, setPersistence] = useState<Persistence>("loading");
  const readable = useRef(false);
  const persisted = useRef(emptyPlannerState);
  const current = useRef(emptyPlannerState);
  const lastUpdate = useRef(Promise.resolve(true));

  function show(next: BrowserPlanner) {
    current.current = next;
    setState(next);
    setStored(persisted.current);
  }

  useEffect(() => {
    const restored = readBrowserPlanner(browserStorage);
    readable.current = restored.readable;
    if (!restored.readable) {
      setPersistence("unreadable");
      return;
    }
    persisted.current = restored.state ?? emptyPlannerState;
    show(persisted.current);
    setPersistence("available");
    function onStorage(event: StorageEvent) {
      if (event.key !== null && event.key !== plannerStorageKey) return;
      // Don't discard this tab's unsaved changes. Edits rebase under the lock on the next attempt.
      if (current.current !== persisted.current) return;
      const latest = readBrowserPlanner(browserStorage);
      if (!latest.readable) return;
      persisted.current = reusePlannerFields(persisted.current, latest.state ?? emptyPlannerState);
      show(persisted.current);
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  function readCurrent() {
    const latest = readBrowserPlanner(browserStorage);
    if (!latest.readable) return;
    const stored = reusePlannerFields(persisted.current, latest.state ?? emptyPlannerState);
    if (current.current === persisted.current) return { stored, next: stored };
    if (stored === persisted.current) return { stored, next: current.current };
    const next = rebaseBrowserPlanner(persisted.current, current.current, stored);
    if (next) return { stored, next };
  }

  /** Resolves to false when the browser did not store the change and only this tab keeps it. */
  function update(apply: Update): Promise<boolean> {
    lastUpdate.current = write(apply);
    return lastUpdate.current;
  }

  /** Waits for all updates made so far. The last one also stores what earlier ones could not. */
  const settled = () => lastUpdate.current;

  async function write(apply: Update): Promise<boolean> {
    let attempted = false;
    const keepInTab = () => {
      attempted = true;
      const next = apply(current.current);
      show(next);
      if (readable.current) setPersistence("unsaved");
      return false;
    };
    if (!readable.current || !navigator.locks) return keepInTab();
    try {
      return await navigator.locks.request(plannerStorageKey, () => {
        const latest = readCurrent();
        if (!latest) return keepInTab();
        attempted = true;
        const next = reusePlannerFields(latest.next, apply(latest.next));
        const saved = next === latest.stored || saveBrowserPlanner(browserStorage, next);
        persisted.current = saved ? next : latest.stored;
        setPersistence(saved ? "available" : "unsaved");
        show(next);
        return saved;
      });
    } catch (error) {
      if (attempted) throw error;
      return keepInTab();
    }
  }

  async function clear(expected: BrowserPlanner, clearRelatedData: () => void) {
    if (!readable.current || !navigator.locks) throw new Error("Browser storage not available");
    await navigator.locks.request(plannerStorageKey, () => {
      const latest = readCurrent();
      if (
        !latest ||
        Object.keys(latest.next).some((key) => {
          const field = key as keyof BrowserPlanner;
          return !Object.is(latest.next[field], expected[field]);
        })
      )
        throw new Error("Browser plan changed before reset");

      const cleared = { ...emptyPlannerState, playlistExcludedArtists: [] };
      if (!saveBrowserPlanner(browserStorage, cleared, clearRelatedData)) {
        setPersistence("unsaved");
        throw new Error("Could not reset browser planner");
      }
      persisted.current = cleared;
      setPersistence("available");
      show(cleared);
    });
  }

  async function restore(apply: Update, restoreRelatedData: () => void) {
    if (!readable.current || !navigator.locks) throw new Error("Browser storage not available");
    await navigator.locks.request(plannerStorageKey, () => {
      const latest = readCurrent();
      if (!latest) throw new Error("Could not read browser planner");
      const next = reusePlannerFields(latest.next, apply(latest.next));
      let relatedError: unknown;
      if (
        !saveBrowserPlanner(browserStorage, next, () => {
          try {
            restoreRelatedData();
          } catch (error) {
            relatedError = error;
            throw error;
          }
        })
      ) {
        throw relatedError ?? new Error("Could not restore browser planner");
      }
      persisted.current = next;
      setPersistence("available");
      show(next);
    });
  }

  return { state, stored, persistence, update, settled, clear, restore };
}
