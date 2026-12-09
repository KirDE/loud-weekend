import { isCalendarDate } from "../../domain/edition-dates.ts";

type DateRangeRule = {
  order: "dayFirst" | "monthFirst";
  before: string;
  after: string;
  month: { name: string; number: number };
  daySeparator: string;
};

function calendarDay(year: number, month: number, day: number) {
  return [year, month.toString().padStart(2, "0"), day.toString().padStart(2, "0")].join("-");
}

/** Validate a closed interval described within a single calendar month. */
export function calendarInterval(year: number, month: number, first: number, last: number) {
  const startDate = calendarDay(year, month, first);
  const endDate = calendarDay(year, month, last);
  if (!isCalendarDate(startDate) || !isCalendarDate(endDate) || last < first || last - first > 7)
    return;
  return { startDate, endDate, year, month };
}

export function readClosedDateRange(marker: string, rule: DateRangeRule) {
  if (!marker.startsWith(rule.before) || !marker.endsWith(rule.after)) return;
  const contained = marker.slice(rule.before.length, marker.length - rule.after.length);
  const year = contained.slice(-4);
  const suffix = (rule.order === "monthFirst" ? ", " : " ") + year;
  if (!/^[1-9][0-9]{3}$/.test(year) || !contained.endsWith(suffix)) return;
  const label = contained.slice(0, -suffix.length);
  const monthMarker = rule.order === "dayFirst" ? " " + rule.month.name : rule.month.name + " ";
  const days =
    rule.order === "dayFirst" && label.endsWith(monthMarker)
      ? label.slice(0, -monthMarker.length)
      : rule.order === "monthFirst" && label.startsWith(monthMarker)
        ? label.slice(monthMarker.length)
        : "";
  const parts = days.split(rule.daySeparator);
  if (parts.length !== 2 || parts.some((day) => !/^\d{1,2}$/.test(day))) return;
  return calendarInterval(Number(year), rule.month.number, Number(parts[0]), Number(parts[1]));
}

export function readClosedIntervalDay(
  marker: string,
  order: DateRangeRule["order"],
  monthName: string,
  weekdays: string[],
  range: NonNullable<ReturnType<typeof calendarInterval>>,
) {
  const separator = marker.indexOf(", ");
  if (separator <= 0) return;
  const weekday = marker.slice(0, separator);
  const label = marker.slice(separator + 2);
  const monthMarker = order === "dayFirst" ? ". " + monthName : monthName + " ";
  const day =
    order === "dayFirst" && label.endsWith(monthMarker)
      ? label.slice(0, -monthMarker.length)
      : order === "monthFirst" && label.startsWith(monthMarker)
        ? label.slice(monthMarker.length)
        : "";
  if (!/^\d{1,2}$/.test(day)) return;
  const date = calendarDay(range.year, range.month, Number(day));
  if (
    date < range.startDate ||
    date > range.endDate ||
    weekdays[new Date(date + "T00:00:00Z").getUTCDay()] !== weekday
  )
    return;
  return date;
}
