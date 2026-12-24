"use client";

import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useState } from "react";

const keyPrefix = "loud-weekend-results:";

type Expanded = { filters: string; limit: number };

/** Keeps only what is still valid: up to three listed festivals and a usable number of cards. */
export function readKeptResults(saved: string | null, festivals: readonly { slug: string }[]) {
  let fields: { selected?: unknown; expanded?: Partial<Expanded> | null } | null = null;
  try {
    fields = JSON.parse(saved ?? "null");
  } catch {
    // Unreadable text counts as nothing saved.
  }
  const chosen: unknown[] = Array.isArray(fields?.selected) ? fields.selected : [];
  const { filters, limit } = fields?.expanded ?? {};
  return {
    selected: festivals
      .map(({ slug }) => slug)
      .filter((slug) => chosen.includes(slug))
      .slice(0, 3),
    expanded:
      typeof filters === "string" &&
      typeof limit === "number" &&
      Number.isInteger(limit) &&
      limit > 0
        ? { filters, limit }
        : undefined,
  };
}

/** For "Clear local data": the kept filters include the search text and the chosen place. */
export function clearKeptResults() {
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith(keyPrefix)) sessionStorage.removeItem(key);
  } catch {
    // Without browser storage, nothing was kept.
  }
}

/** The comparison and the expanded list of one results page, kept until the tab is closed. */
export function useKeptResults(festivals: readonly { slug: string }[]) {
  const page = (usePathname() ?? "").replace(/^\/(?:en|de|ru)(?=\/|$)/, "");
  const key = keyPrefix + page;
  const [selected, setSelected] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<Expanded>();
  const [restored, setRestored] = useState(false);

  // Before the first paint: the browser needs the full list to return to the old scroll position.
  useLayoutEffect(() => {
    try {
      const kept = readKeptResults(sessionStorage.getItem(key), festivals);
      setSelected(kept.selected);
      setExpanded(kept.expanded);
    } catch {
      // Without browser storage, both last until the visitor leaves the page.
    }
    setRestored(true);
  }, [key]);

  useEffect(() => {
    if (!restored) return;
    try {
      if (selected.length || expanded)
        sessionStorage.setItem(key, JSON.stringify({ selected, expanded }));
      else sessionStorage.removeItem(key);
    } catch {
      // The page itself still has both.
    }
  }, [key, restored, selected, expanded]);

  return { selected, setSelected, expanded, setExpanded };
}
