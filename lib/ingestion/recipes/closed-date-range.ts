import { isCalendarDate } from "../../domain/edition-dates.ts";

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
