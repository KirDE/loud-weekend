import type { FestivalEdition } from "../domain/edition";

export function parseSeasonYear(value: string): number | undefined {
  return /^[1-9][0-9]{3}$/.test(value) ? Number(value) : undefined;
}

/** A heading for the whole catalogue may name a year only if every displayed record agrees. */
export function sharedSeasonYear(items: readonly { editionYear?: number }[]) {
  const year = items[0]?.editionYear;
  return year !== undefined &&
    parseSeasonYear(String(year)) === year &&
    items.every((item) => item.editionYear === year)
    ? year
    : undefined;
}

export function publicSeasonEditions(editions: readonly FestivalEdition[]) {
  return editions.filter((edition) => {
    if (edition.recordState === "current") return true;
    if (edition.recordState === "archived") return Boolean(edition.snapshotAt);
    return edition.provenance.some(({ field }) => field === "edition");
  });
}

export function seasonYears(editions: readonly FestivalEdition[]) {
  return [...new Set(editions.map(({ editionYear }) => editionYear))].sort((a, b) => b - a);
}
