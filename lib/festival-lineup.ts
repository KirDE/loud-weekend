import type { Festival, LineupDayAppearance, TimetableEntry } from "@/lib/domain/festival";

import { editionOnHiatus } from "./edition-lifecycle.ts";

export type LineupSort = "official" | "alphabetical" | "chronological" | "popularity";

export function lineupDayProfileSlugs(
  appearances: Festival["lineupDays"],
  publicArtists: readonly { slug: string }[],
): string[] {
  if (!appearances?.length) return [];
  const available = new Set(publicArtists.map(({ slug }) => slug));
  return appearances.map(({ artistSlug }) => artistSlug).filter((slug) => available.has(slug));
}

/** Profiles of the announced acts, so that a page does not send the whole catalogue to the browser. */
export function lineupProfiles<Artist extends { name: string }>(
  { headliners, lineup }: { headliners: readonly string[]; lineup: readonly string[] },
  publicArtists: readonly Artist[],
): Artist[] {
  const announced = new Set([...headliners, ...lineup]);
  return publicArtists.filter(({ name }) => announced.has(name));
}

export function sortFestivalLineup(
  item: { lineup: readonly string[]; timetable?: readonly TimetableEntry[] },
  sort: LineupSort,
  locale: string,
  popularity: Readonly<Record<string, number | null | undefined>> = {},
) {
  const first = new Map<string, string>();
  for (const entry of item.timetable ?? []) {
    if (
      entry.status !== "scheduled" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entry.date) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(entry.start)
    )
      continue;
    const date = new Date(`${entry.date}T00:00:00Z`);
    if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== entry.date)
      continue;
    const time = `${entry.date}T${entry.start}`;
    if (!first.has(entry.artist) || time < first.get(entry.artist)!) first.set(entry.artist, time);
  }
  const collator = new Intl.Collator(locale, { sensitivity: "base" });
  const knownPopularity = (name: string) => {
    const value = popularity[name];
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100
      ? value
      : null;
  };
  return item.lineup
    .map((name, position) => ({ name, position }))
    .sort((a, b) => {
      let order = 0;
      if (sort === "alphabetical") order = collator.compare(a.name, b.name);
      if (sort === "chronological") {
        const left = first.get(a.name),
          right = first.get(b.name);
        order =
          left === right
            ? 0
            : left === undefined
              ? 1
              : right === undefined
                ? -1
                : left.localeCompare(right);
      }
      if (sort === "popularity") {
        const left = knownPopularity(a.name),
          right = knownPopularity(b.name);
        order = left === right ? 0 : left === null ? 1 : right === null ? -1 : right - left;
      }
      return order || a.position - b.position;
    })
    .map(({ name }) => name);
}

type FestivalLineup = { headliners: readonly string[]; lineup: readonly string[] } & Partial<
  Pick<Festival, "slug" | "editionYear" | "officialUrl" | "editionLifecycle">
>;

export function announcedArtists(item: FestivalLineup) {
  return editionOnHiatus(item) ? [] : [...item.headliners, ...item.lineup];
}

/**
 * Announced names that the reviewed day list reports as cancelled. The roster can still contain them.
 * Different acts can share a name, so a name stays valid while one act of that name plays.
 */
export function cancelledNames(days: Festival["lineupDays"] = []) {
  const playing = new Set(days.filter((day) => !day.cancelled).map((day) => day.artist));
  return new Set(days.map((day) => day.artist).filter((name) => !playing.has(name)));
}

/** The same decision for one act, where its slug is known. */
export function isCancelledAct(days: Festival["lineupDays"], artistSlug: string) {
  return days?.some((day) => day.cancelled && day.artistSlug === artistSlug) ?? false;
}

/** Acts of the day list in the order of the bill. Where acts share a name, the slug tells their places apart. */
export function inBillOrder(
  acts: readonly LineupDayAppearance[],
  bill: readonly { name: string; slug?: string }[],
) {
  const slugs = new Map(bill.map(({ slug }, index) => [slug, index]));
  const names = new Map(bill.map(({ name }, index) => [name, index]));
  const place = ({ artist, artistSlug }: LineupDayAppearance) =>
    slugs.get(artistSlug) ?? names.get(artist) ?? bill.length;
  return acts.toSorted((a, b) => place(a) - place(b));
}

/** The acts of each day of the reviewed day list. Those without a day come last, as "unassigned". */
export function lineupDayGroups(days: NonNullable<Festival["lineupDays"]>) {
  const dates = [...new Set(days.flatMap((act) => act.dates))].sort();
  return [
    ...dates.map((date) => ({ date, acts: days.filter((act) => act.dates.includes(date)) })),
    { date: "unassigned", acts: days.filter((act) => !act.dates.length) },
  ].filter(({ acts }) => acts.length);
}

export function hasAnnouncedLineup(item: FestivalLineup) {
  return announcedArtists(item).length > 0;
}

// Published acts are evidence of announcements, not of a final roster.
export function lineupPresentation(item: FestivalLineup & Pick<Festival, "finalLineup">) {
  if (!hasAnnouncedLineup(item)) return { tone: "tba", label: "noCurrentActs" } as const;
  return item.finalLineup
    ? ({ tone: "confirmed", label: "finalLineup" } as const)
    : ({ tone: "partial", label: "actsAnnounced" } as const);
}
