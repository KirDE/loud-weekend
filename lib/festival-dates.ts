import type { Festival } from "./domain/festival";
import { editionDateProblem, isCalendarDate } from "./domain/edition-dates.ts";

import { editionOnHiatus } from "./edition-lifecycle.ts";

type Dates = Pick<Festival, "startDate" | "endDate"> &
  Partial<Pick<Festival, "slug" | "editionYear" | "officialUrl" | "editionLifecycle">>;

export function parseFestivalDate(value: string | undefined): Date | null {
  return isCalendarDate(value) ? new Date(value + "T00:00:00Z") : null;
}

export function festivalDateInterval(item: Dates): { start: Date; end: Date } | null {
  const start = item.startDate;
  const end = item.endDate ?? start;
  if (!isCalendarDate(start) || !isCalendarDate(end) || start > end) return null;
  return { start: new Date(start + "T00:00:00Z"), end: new Date(end + "T00:00:00Z") };
}

/** The first and the last day with their weekdays. */
export function formatFestivalDays(
  { start, end }: NonNullable<ReturnType<typeof festivalDateInterval>>,
  locale: string,
) {
  const format = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  // Node puts thin spaces around the dash and browsers do not, but both must render the same text.
  return format.formatRange(start, end).replaceAll("\u2009", " ");
}

/** Over on `today` (YYYY-MM-DD): the last day still counts, and a paused edition has no valid dates. */
export function festivalEnded(item: Dates, today: string): boolean {
  const interval = editionOnHiatus(item) ? null : festivalDateInterval(item);
  return interval !== null && interval.end < new Date(today);
}

/** The published dates of an edition, with or without evidence: docs/calendar-subscriptions.md#published-dates */
export function editionDateInterval(item: Dates & { editionYear: number }) {
  const problem = editionDateProblem(item.editionYear, item.startDate, item.endDate);
  return problem ? null : festivalDateInterval(item);
}

export function monthIndex(date: Date): number {
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** Month is 1–12; omit year only for the season-wide discovery filter. */
export function festivalOverlapsMonth(item: Dates, month: number, year?: number): boolean {
  if (editionOnHiatus(item)) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  const interval = festivalDateInterval(item);
  if (!interval) return false;
  const first = monthIndex(interval.start),
    last = monthIndex(interval.end);
  if (year !== undefined) {
    const target = year * 12 + month - 1;
    return target >= first && target <= last;
  }
  const offset = (month - 1 - interval.start.getUTCMonth() + 12) % 12;
  return first + offset <= last;
}

export function availableFestivalMonths(items: readonly Dates[]): number[] {
  return Array.from({ length: 12 }, (_, index) => index + 1).filter((month) =>
    items.some((item) => festivalOverlapsMonth(item, month)),
  );
}

/** The parts of a short date, for example "Jun 10 – 12" and "Thu–Sat · 2027". Null without dates. */
export function shortFestivalDates(item: Dates, locale: string) {
  const interval = editionOnHiatus(item) ? null : festivalDateInterval(item);
  if (!interval) return null;
  // Browsers disagree about the kind of space around the dash, and React compares it with the server's.
  const range = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" })
      .formatRange(interval.start, interval.end)
      .replace(/\s/g, " ");
  const year = interval.start.getUTCFullYear();
  return {
    // Two different years are already part of this text.
    days: range({ day: "numeric", month: "short" }),
    details:
      range({ weekday: "short" }).replace(" – ", "–") +
      (year === interval.end.getUTCFullYear() ? ` · ${year}` : ""),
  };
}

export function formatFestivalDateRange(
  item: Dates,
  locale: string,
  unknown: string,
  hiatus = "Edition on hiatus",
): string {
  if (editionOnHiatus(item)) return hiatus;
  const interval = festivalDateInterval(item);
  if (!interval) return unknown;
  const formatter = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  const start = formatter.format(interval.start);
  return interval.start.valueOf() === interval.end.valueOf()
    ? start
    : `${start} – ${formatter.format(interval.end)}`;
}
