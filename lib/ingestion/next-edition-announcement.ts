import type { AnyNode } from "domhandler";
import { editionDateProblem } from "../domain/edition-dates.ts";
import { nonCreditMarkup } from "./recipe-program/candidate-edition-witness.ts";
import { dayFirst, declinedMonth } from "./recipe-program/replacement-facts.ts";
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

/**
 * Month names as they are written beside a day, with "M07" or "Y07" for July. "Y" marks a name that only languages
 * with the year in front use, as "liepos" and "július". A name for two months, as "listopada", counts for none.
 */
const months = new Map<string, string>();
for (const language of languages) {
  const [start] = new Intl.DateTimeFormat(language, { dateStyle: "long" }).formatToParts();
  const mark = start.type === "year" ? "Y" : "M";
  for (const style of ["long", "short"] as const) {
    const format = new Intl.DateTimeFormat(language, {
      day: "numeric",
      month: style,
      timeZone: "UTC",
    });
    for (let month = 1; month <= 12; month++) {
      const parts = format.formatToParts(Date.UTC(2000, month - 1));
      const name = fold(parts.find(({ type }) => type === "month")!.value).replace(".", "");
      const number = String(month).padStart(2, "0");
      const known = months.get(name) ?? mark + number;
      months.set(name, (known[0] === mark ? mark : "M") + (known.endsWith(number) ? number : "00"));
    }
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

/** Latvian and Estonian case forms, as "jūlijā", which the table does not have. */
const declinedMonths = Array.from(
  { length: 12 },
  (_, index) => new RegExp(`^${fold(declinedMonth(index + 1))}$`, "u"),
);

const markMonth = (word: string) => {
  const declined = declinedMonths.findIndex((form) => form.test(word)) + 1;
  return months.get(word) ?? (declined ? "M" + String(declined).padStart(2, "0") : word);
};

const joined = /\s*[-‐‑‒–—−]\s*|\s+(?:to|till|until|through|bis|tot|til|do|au|al|ao|a|lidz)\s+/gu;
const until = " ?- ?";
const day = (name: string) => String.raw`(?<${name}>\d{1,2})(?:st|nd|rd|th|er|\.| ?d\.)?`;
const word = (name: string) => String.raw`(?:de )?[MY](?<${name}>\d\d)\.?`;
/** "2028 m. liepos", "2028. gada 12." and "2028.07.12" show that the year belongs to the date behind it. */
const year = String.raw`(?<year>20\d\d)(?!\d| ?m\. ?[MY]|\. ?gada (?:no )?\d|[./-]\d\d?[./-]\d)`;
const startYear = String.raw`(?:,? ?(?:de )?(?<startYear>20\d\d)\.?)?`;
/** A copyright year and the end of "2009-2028" have no name: the dates behind them get no year. */
const leadingYear = String.raw`(?:(?<!(?:©|\(c\)|copyright).{0,60}|[\d/-]|\d{4} - )(?<year>20\d\d)|20\d\d)`;
/** After a spaced dash a number before a word, a price or a time ends no range, as in "July 12 - 14 bands". */
const lastDay = String.raw`\d\d?(?: d\.|(?! ?[\p{L}\p{Sc}%+:]| ?(?!20\d\d)\d|[.,][\d-]))`;
const afterYear = (mark: string, end = "") =>
  String.raw`${leadingYear}${mark}${word("from")} ${day("first")}` +
  String.raw`(?:(?:-|${until}(?=[MY]|${lastDay}))(?:${word("to")} )?${day("last")}|(?!(?:\.| ?d\.)?${until}))` +
  String.raw`(?![.:]?\d|\p{L}${end})`;

/** A range or a single date with its year. A single date is no range, but its year belongs to no other date. */
const dates = new RegExp(
  [
    // 12.-14. Juli 2028, 30 June - 2 July 2028, 12 al 14 de julio de 2028, 12 July 2028 - 14 July 2028
    String.raw`(?<![\d.MY]|\d:)(?:${day("first")}(?: ${word("from")}${startYear})?${until})?` +
      String.raw`${day("last")} ${word("to")},? (?:de )?${year}`,
    // July 12-14, 2028, July 12, 2028 - July 14, 2028, but in "július 8-10., 2028. július 12." the year comes first
    String.raw`${word("from")} (?:${day("first")}${startYear}${until}(?:${word("to")} )?)?${day("last")}` +
      String.raw`(?!(?<=\.),? 20\d\d\. ?Y),? ${year}`,
    // 12.-14.07.2028, 30.06.-02.07.2028, 12.07.2028 - 14.07.2028
    String.raw`(?<![\d.MY]|\d:)(?:(?<first>\d{1,2})\.?(?: ?(?<from>\d{1,2})\.?${startYear})?${until})?` +
      String.raw`(?<last>\d{1,2})(?:\. ?| )(?<to>\d{1,2})\. ?${year}`,
    // 2028. gada 12.-14. jūlijs, 2028. gada 30. jūnijs - 2. jūlijs
    String.raw`${leadingYear}\. ?gada (?:no )?(?:${day("first")}(?: ?${word("from")})?${until})?` +
      String.raw`${day("last")} ?${word("to")}`,
    // 2028 m. liepos 12-14 d., 2028. július 12-14., 2028. június 30. - július 2.
    afterYear(String.raw`(?: ?m\. ?|\.? ?(?=Y))`),
    // 2028 June 12-14, but in "since 2009. July 12-14, 2028" the second year counts, and in "12-14 липня 2028" the
    // unknown word can be a month
    afterYear(String.raw`(?<!\d${until}\d\d?\.? \p{L}+,? 20\d\d)\.? `, String.raw`|,? 20\d\d`),
  ].join("|"),
  "gu",
);

/** The only complete date range of the year in a short text. The search uses every year for one date only. */
function readInterval(text: string, editionYear: number) {
  const found = new Set<string>();
  const read = (...match: unknown[]) => {
    const groups = match.at(-1) as Record<string, string | undefined>;
    const { first, last, from = groups.to, to = from, year, startYear = year } = groups;
    if (first && last && from && to && year && startYear) {
      const start = [startYear, from.padStart(2, "0"), first.padStart(2, "0")].join("-");
      const end = [year, to.padStart(2, "0"), last.padStart(2, "0")].join("-");
      if (
        !editionDateProblem(editionYear, start, end) &&
        Date.parse(end) - Date.parse(start) < MAX_FESTIVAL_DAYS * 86_400_000
      )
        found.add(start + "/" + end);
    }
    return "|";
  };
  const source = fold(text)
    .replace(joined, (dash) => (/\s/u.test(dash) ? " - " : "-"))
    .replace(/\p{L}+/gu, markMonth);
  dayFirst(source.replace(dates, read), editionYear).replace(dates, read);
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
