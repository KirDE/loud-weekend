import type { Festival } from "./domain/festival.ts";
import { editionOnHiatus } from "./edition-lifecycle.ts";
import { festivalDateInterval } from "./festival-dates.ts";
import { calendarEligible, isCalendarAttendance } from "./planning.ts";

type Dates = Pick<
  Festival,
  | "slug"
  | "name"
  | "city"
  | "country"
  | "startDate"
  | "endDate"
  | "editionYear"
  | "editionLifecycle"
  | "officialUrl"
>;

/** Saved, or marked Going or Maybe. */
export function chosenFestival(
  planner: {
    favoriteFestivals: readonly string[];
    editionAttendance: (slug: string, year?: number) => unknown;
  },
  slug: string,
  editionYear?: number,
) {
  return (
    planner.favoriteFestivals.includes(slug) ||
    isCalendarAttendance(planner.editionAttendance(slug, editionYear))
  );
}

export function personalCalendar<T extends Dates>(
  festivals: readonly T[],
  attendanceFor: (slug: string, year?: number) => string | undefined,
) {
  const dated: { festival: T; start: Date; end: Date }[] = [];
  const undated: T[] = [];
  for (const festival of festivals) {
    const attendance = attendanceFor(festival.slug, festival.editionYear);
    if (!isCalendarAttendance(attendance)) continue;
    if (editionOnHiatus(festival)) continue;
    const interval = festivalDateInterval(festival);
    if (interval && calendarEligible(festival)) dated.push({ festival, ...interval });
    else undated.push(festival);
  }
  dated.sort(
    (a, b) =>
      a.start.valueOf() - b.start.valueOf() || a.festival.slug.localeCompare(b.festival.slug),
  );
  const conflicts = dated.flatMap((left, index) => {
    const pairs = [];
    for (let next = index + 1; next < dated.length; next++) {
      const right = dated[next];
      if (right.start > left.end) break;
      pairs.push({
        first: left.festival,
        second: right.festival,
        range: {
          startDate: right.start.toISOString().slice(0, 10),
          endDate: (left.end < right.end ? left.end : right.end).toISOString().slice(0, 10),
        },
      });
    }
    return pairs;
  });
  return { dated: dated.map(({ festival }) => festival), undated, conflicts };
}
