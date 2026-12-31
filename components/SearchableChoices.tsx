"use client";

import { useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { recordsByName } from "@/lib/discovery-suggestions";

const batch = 12;

type Choice = {
  slug: string;
  name: string;
  label: string;
  checked: boolean;
  disabled: boolean;
};

/** A list of checkboxes with a search. It starts short, so that what follows it stays within reach. */
export function SearchableChoices({
  search,
  choices,
  noMatch,
  empty,
  showAll,
  onSearch,
  onToggle,
  children,
}: {
  search: string;
  choices: Choice[];
  noMatch: string;
  /** Shown without a search. */
  empty?: string;
  showAll: (count: number) => string;
  onSearch?: () => void;
  onToggle: (slug: string) => void;
  children: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const found = recordsByName(query, choices);
  const shown = expanded ? found : found.slice(0, batch);
  return (
    <>
      <label>
        {search}
        <input
          type="search"
          value={query}
          onChange={({ target }) => {
            setQuery(target.value);
            onSearch?.();
          }}
        />
      </label>
      {children}
      <p role="status">{found.length ? "" : query.trim() ? noMatch : empty}</p>
      {!!shown.length && (
        <div ref={list} className="playlistFestivalGrid">
          {shown.map(({ slug, label, checked, disabled }) => (
            <label key={slug}>
              <input
                type="checkbox"
                disabled={disabled}
                checked={checked}
                onChange={() => onToggle(slug)}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      )}
      {shown.length < found.length && (
        <button
          type="button"
          onClick={() => {
            flushSync(() => setExpanded(true));
            // This button is gone now. Continue with the first checkbox that it added.
            list.current
              ?.querySelector<HTMLElement>(`label:nth-child(n + ${batch + 1}) input:enabled`)
              ?.focus();
          }}
        >
          {showAll(found.length)}
        </button>
      )}
    </>
  );
}
