import type { AnyNode } from "domhandler";
import { editionDateProblem } from "../domain/edition-dates.ts";
import { nonCreditMarkup } from "./recipe-program/candidate-edition-witness.ts";
import { admissionVisible } from "./recipes/admission-evidence.ts";
import { loadPage } from "./recipes/page-branches.ts";

const MAX_EXCERPT = 300;
const MAX_FESTIVAL_DAYS = 14;
const languages = "en de nl fr es pt it da sv nb fi is et lv lt pl cs sk hu sl hr ro bg el".split(
  " ",
);

const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

/** Month names as they are written beside a day. A name for two months, as "listopada", counts for none. */
const months = new Map<string, number>();
for (const language of languages)
  for (const style of ["long", "short"] as const) {
    const format = new Intl.DateTimeFormat(language, {
      day: "numeric",
      month: style,
      timeZone: "UTC",
    });
    for (let month = 1; month <= 12; month++) {
      const parts = format.formatToParts(Date.UTC(2000, month - 1));
      const name = fold(parts.find(({ type }) => type === "month")!.value).replace(".", "");
      months.set(name, (months.get(name) ?? month) === month ? month : 0);
    }
  }

/** Endings of a day and small words before a month, as in "8th of July" or "1º de julho". */
const connecting = /^(?:st|nd|rd|th|er|e|o|a|of|the|d|de|den|der|dem|del|di|do|da)$/;

/** A day beside a month name, as "8. Juli", "July the 8th" or "8 de julio". */
export function namesCalendarDay(text: string) {
  const words = fold(text).match(/\p{L}+|\d+/gu) ?? [];
  const parts = words.filter((word) => !connecting.test(word));
  const isDay = (part = "") => /^\d{1,2}$/.test(part);
  // Some languages write a number as the short month. Two numbers alone are no day here.
  return parts.some(
    (part, index) =>
      !isDay(part) && months.has(part) && (isDay(parts[index - 1]) || isDay(parts[index + 1])),
  );
}

const joined = /\s*[-‐‑‒–—−]\s*|\s+(?:to|till|until|through|bis|tot|til|do|au|al|ao|a)\s+/gu;
const day = (name: string) => String.raw`(?<${name}>\d{1,2})(?:st|nd|rd|th|er|\.)?`;
const word = (name: string) => String.raw`(?:de )?(?<${name}>\p{L}+)\.?`;
const year = String.raw`(?<year>20\d\d)(?!\d)`;
const startYear = String.raw`(?:,? ?(?:de )?(?<startYear>20\d\d))?`;
const ranges = [
  // 12.-14. Juli 2028, 30 June - 2 July 2028, 12 al 14 de julio de 2028, 12 July 2028 - 14 July 2028
  String.raw`(?<![\d.])${day("first")}(?: ${word("from")}${startYear})?-${day("last")} ${word("to")},? (?:de )?${year}`,
  // July 12-14, 2028, July 12, 2028 - July 14, 2028
  String.raw`${word("from")} ${day("first")}${startYear}-(?:${word("to")} )?${day("last")},? ${year}`,
  // 12.-14.07.2028, 30.06.-02.07.2028, 12.07.2028 - 14.07.2028
  String.raw`(?<![\d.])${day("first")}(?: ?(?<from>\d{1,2})\.?${startYear})?-${day("last")} ?(?<to>\d{1,2})\. ?${year}`,
].map((pattern) => new RegExp(pattern, "gu"));

/** The only complete date range of the year in a short text. */
function readInterval(text: string, editionYear: number) {
  const found = new Set<string>();
  const source = fold(text).replace(joined, "-");
  for (const range of ranges)
    for (const { groups = {} } of source.matchAll(range)) {
      const from = groups.from ?? groups.to;
      const date = (day: string, month: string, year = groups.year) =>
        [year, String(months.get(month) ?? month).padStart(2, "0"), day.padStart(2, "0")].join("-");
      const start = date(groups.first, from, groups.startYear);
      const end = date(groups.last, groups.to ?? from);
      if (
        !editionDateProblem(editionYear, start, end) &&
        Date.parse(end) - Date.parse(start) < MAX_FESTIVAL_DAYS * 86_400_000
      )
        found.add(start + "/" + end);
    }
  return found.size === 1 ? [...found][0] : undefined;
}

/**
 * Read the announcement of an edition from a page: one short visible text with the festival's name and a complete
 * date range of that year. Two texts with different ranges contradict each other and announce nothing.
 */
export function readEditionAnnouncement(
  body: string,
  editionYear: number,
  namesFestival: (text: string) => boolean,
) {
  const html = loadPage(body);
  const ignored = new Set<AnyNode>(html(nonCreditMarkup).toArray());
  const announced = new Map<string, string>();
  /** Visit every element once, the inner ones first. A text over the limit has no value. */
  const read = (node: AnyNode): string | undefined => {
    if (node.type === "text") return node.data;
    if (!("children" in node) || ignored.has(node) || !admissionVisible(html, html(node)))
      return "";
    let text: string | undefined = "";
    for (const child of node.children) {
      const part = read(child);
      const gap = child.type === "text" || ("name" in child && child.name === "sup") ? "" : " ";
      text = text === undefined || part === undefined ? undefined : text + gap + part + gap;
    }
    text = text?.replace(/\s+/gu, " ");
    if (text === undefined || text.length > MAX_EXCERPT) return;
    const interval = text.includes(String(editionYear)) && readInterval(text, editionYear);
    if (interval && !announced.has(interval) && namesFestival(text))
      announced.set(interval, text.trim());
    return text;
  };
  for (const root of html("head > title, body").toArray()) read(root);
  if (announced.size !== 1) return;
  const [[interval, excerpt]] = announced;
  const [startDate, endDate] = interval.split("/");
  return { startDate, endDate, excerpt };
}
