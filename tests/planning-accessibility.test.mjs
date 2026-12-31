import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
const comparison = await readFile(
  new URL("../components/FestivalComparison.tsx", import.meta.url),
  "utf8",
);
const explorer = await readFile(
  new URL("../components/FestivalExplorer.tsx", import.meta.url),
  "utf8",
);
const search = await readFile(
  new URL("../components/DiscoverySearch.tsx", import.meta.url),
  "utf8",
);
const panel = await readFile(
  new URL("../components/DiscoveryFilterPanel.tsx", import.meta.url),
  "utf8",
);
const card = await readFile(new URL("../components/FestivalCard.tsx", import.meta.url), "utf8");
const provider = await readFile(
  new URL("../components/LanguageProvider.tsx", import.meta.url),
  "utf8",
);

test("every supported locale contains the same planning catalog", () => {
  const planningKeys = [
    "filterSearch",
    "filterMonth",
    "allMonths",
    "filterGenre",
    "allGenres",
    "filterOrigin",
    "fromOrigin",
    "filterDistance",
    "anyDistance",
    "withinDistance",
    "officialTicketsOnly",
    "compare",
    "compareFestival",
    "removeFestivalComparison",
    "comparisonSelected",
    "comparisonRemoved",
    "comparisonLimit",
    "comparisonInstructions",
    "planningDetail",
    "dates",
    "locationDistance",
    "distanceUnavailable",
    "tickets",
    "unavailable",
    "lineupOverlap",
    "sharedActs",
    "noLineupOverlap",
    "noDiscoveryMatches",
  ];
  for (const key of planningKeys)
    assert.equal(
      (provider.match(new RegExp(`\\b${key}:`, "g")) || []).length,
      3,
      `${key} must exist in en, de and ru`,
    );
  assert.ok(
    provider.includes("replaceAll(`{${name}}`, String(value))"),
    "translations must interpolate accessible names and announcements",
  );
});

test("planning filters and comparison controls expose accessible names and state", () => {
  for (const marker of [
    'aria-label={t("filterSearch")}',
    'aria-label={t("filterMonth")}',
    'aria-label={t("filterGenre")}',
    // These two have a visible label.
    '<label>\n            {t("filterOrigin")}\n            <select',
    '<label>\n            {t("filterDistance")}\n            <select',
    "aria-pressed={compared}",
    'aria-label={t("compareFestival", { festival: item.name })}',
    'role="status"',
    'aria-live="polite"',
    '<th scope="col"',
    '<th scope="row"',
    'className="comparisonScroll" tabIndex={0}',
  ])
    assert.ok(
      (explorer + search + panel + card + comparison).includes(marker),
      `missing accessible behavior: ${marker}`,
    );
});

test("planning UI has no remaining hard-coded English control or comparison copy", () => {
  for (const text of [
    "All months",
    "Official tickets only",
    "+ Compare",
    "Planning detail",
    "distance unavailable",
    "Availability not confirmed",
    "No announced lineup overlap yet",
    "Try a wider distance",
  ]) {
    assert.equal(
      (explorer + panel + card).includes(text),
      false,
      `hard-coded planning copy remains: ${text}`,
    );
  }
});
