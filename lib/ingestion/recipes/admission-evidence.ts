import type { CheerioAPI } from "cheerio";
import { calendarInterval } from "./closed-date-range.ts";
import { everyBranch, type KnownBranches } from "./page-branches.ts";

type Selection = ReturnType<CheerioAPI>;

export const englishMonths = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const text = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();

export function htmlChildren(root: Selection, path: string) {
  return path.split(" > ").reduce((matches, part) => matches.children(part), root);
}

const visibleBranches: KnownBranches = new WeakMap();
const enabledBranches: KnownBranches = new WeakMap();

export function admissionVisible(html: CheerioAPI, selection: Selection) {
  return everyBranch(selection, visibleBranches, (node) => {
    const element = html(node);
    const style = element.attr("style") ?? "";
    return (
      !element.is("script,style,template,noscript,[hidden],[inert]") &&
      element.attr("aria-hidden")?.trim().toLowerCase() !== "true" &&
      !/(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))/i.test(style) &&
      !/opacity\s*:\s*[+-]?(?:0+(?:\.0*)?|\.0+)(?:e[+-]?\d+)?%?\s*(?:;|!|$)/i.test(style)
    );
  });
}

export function admissionEnabled(html: CheerioAPI, selection: Selection) {
  return everyBranch(selection, enabledBranches, (node) => {
    const element = html(node);
    return (
      !element.is("[disabled]") && element.attr("aria-disabled")?.trim().toLowerCase() !== "true"
    );
  });
}

export function readVisibleLineupText(
  html: CheerioAPI,
  selected: Selection,
  render: (selected: Selection) => string = (scope) => scope.text(),
) {
  if (
    selected.length !== 1 ||
    !admissionVisible(html, selected) ||
    selected
      .find("*")
      .toArray()
      .some((part) => !admissionVisible(html, html(part)))
  ) {
    return;
  }
  return text(render(selected));
}

export function namedCalendarRange(year: number, name: string, first: number, last: number) {
  const month =
    englishMonths.findIndex((month) => [month, month.slice(0, 3)].includes(name.toLowerCase())) + 1;
  return calendarInterval(year, month, first, last);
}

export function readNamedDateRange(markers: string[]) {
  if (!markers.length || markers.length > 8) return;
  const intervals = markers.map((marker) => {
    const match = /^(\d{1,2})\s*[-–—]\s*(\d{1,2})\s+([A-Za-z]+)\s+(20\d{2})$/.exec(marker);
    if (!match) return;
    const [, first, last, name, year] = match;
    return namedCalendarRange(Number(year), name, Number(first), Number(last));
  });
  const [first] = intervals;
  if (
    !first ||
    intervals.some(
      (range) => range?.startDate !== first.startDate || range.endDate !== first.endDate,
    )
  )
    return;
  return first;
}
