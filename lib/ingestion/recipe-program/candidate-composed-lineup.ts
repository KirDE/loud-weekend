import type { CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { z } from "zod";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import { calendarInterval } from "../recipes/closed-date-range.ts";
import { MAX_FIELD_VALUES } from "../recipes/schema.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import {
  hasCurrentEditionMarkers,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
} from "./candidate-edition-witness.ts";
import { programEvidenceLocator } from "./evidence.ts";

type Interval = NonNullable<ReturnType<typeof calendarInterval>>;
type Selection = ReturnType<CheerioAPI>;
const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}<>]+$/u);
export const editionTemplate = label.refine((value) => /^[^{}]*\{year\}[^{}]*$/u.test(value));
export const textBillAuthority = z.strictObject({
  role: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  section: programEvidenceLocator,
  title: programEvidenceLocator,
  titlePrefix: editionTemplate,
  paragraphs: programEvidenceLocator,
  firstLine: editionTemplate,
  endPrefix: label,
  weekdays: z
    .array(label.max(32).regex(/^\p{L}+$/u))
    .length(7)
    .refine((names) => new Set(names).size === 7),
});

export const normalizedText = (value: string) =>
  value.normalize("NFC").replace(/\s+/gu, " ").trim();
export const forEdition = (template: string, year: number) =>
  template.replace("{year}", String(year));

export function isEditorialMarkup(html: CheerioAPI, selected: Selection) {
  return (
    !selected.is("nav,footer,aside,form,header,section[aria-hidden=true]") &&
    selected
      .toArray()
      .every(
        (node) =>
          !/(?:^|\s)(?:navigation|contentinfo|complementary|banner)(?:\s|$)/i.test(
            html(node).attr("role") ?? "",
          ),
      )
  );
}

export function usableEditorialBranch(html: CheerioAPI, selected: Selection, year: number) {
  if (selected.length !== 1 || !selected.closest("body").length) return false;
  const ancestors = selected.add(selected.parentsUntil("html"));
  return (
    isEditorialMarkup(html, ancestors) &&
    hasCurrentEditionMarkers(html, ancestors, year) &&
    admissionVisible(html, selected)
  );
}
export function witnessText(html: CheerioAPI, selected: Selection) {
  if (selected.length !== 1 || !admissionVisible(html, selected.add(selected.find("*")))) return;
  const value = normalizedText(renderedTicketText(selected));
  return value && value.length <= 500 ? value : undefined;
}

type Line = { value: string; valid: boolean };
const billDateLine = /^(\p{L}+) (\d{1,2})\.(\d{1,2})\.(20\d{2})$/u;

function readParagraphLines(html: CheerioAPI, paragraphs: Selection, year: number) {
  const lines: Line[] = [];
  let parts: string[] = [];
  let valid = true;
  let visited = 0;
  function flush() {
    const value = normalizedText(parts.join(""));
    if (value || !valid) lines.push({ value, valid: valid && value.length <= 500 });
    valid = true;
    parts = [];
  }
  function read(node: AnyNode, parentValid: boolean, depth: number): boolean {
    if (++visited > MAX_SCOPED_EVIDENCE_ELEMENTS || depth > 16) return false;
    if (node.type === "text") {
      parts.push(node.data);
      if (node.data.trim()) valid &&= parentValid;
    } else if (node.type !== "comment") {
      const element = html(node);
      const allowed =
        element.is("br,span,b,strong,em,i") &&
        admissionVisible(html, element) &&
        hasCurrentEditionMarkers(html, element, year) &&
        !element.is("[aria-label],[aria-labelledby],[title]");
      valid &&= allowed && parentValid;
      if (element.is("br")) {
        flush();
      } else if (
        !element
          .contents()
          .toArray()
          .every((child) => read(child, parentValid && allowed, depth + 1))
      ) {
        return false;
      }
    }
    return true;
  }
  for (const paragraph of paragraphs.toArray()) {
    const selected = html(paragraph);
    const visible = usableEditorialBranch(html, selected, year);
    if (
      !selected
        .contents()
        .toArray()
        .every((child) => read(child, visible, 0))
    )
      return;
    flush();
  }
  return lines;
}

function calendarBill(lines: Line[], range: Interval, weekdays: string[]) {
  const headliners: string[] = [],
    lineup: string[] = [];
  let dayCount = 0;
  let billed = false;
  const seen = new Set<string>();
  for (const { value, valid } of lines) {
    if (!valid) return;
    const parsed = billDateLine.exec(value);
    if (parsed) {
      if (dayCount && !billed) return;
      const [, weekday, day, month, year] = parsed;
      const date = calendarInterval(
        Number(year),
        Number(month),
        Number(day),
        Number(day),
      )?.startDate;
      if (
        !date ||
        date > range.endDate ||
        Date.parse(date) !== Date.parse(range.startDate) + dayCount * 86400000 ||
        weekdays[new Date(date).getUTCDay()] !== weekday
      )
        return;
      dayCount++;
      billed = false;
      continue;
    }
    const names = value.split(/,\s*/u);
    if (!dayCount || (!billed && names.length !== 1) || seen.size + names.length > MAX_FIELD_VALUES)
      return;
    for (const name of names) {
      const key = name.toLowerCase();
      if (!name || name.length > 100 || /[<>:;!?€]|\p{Cc}|\b20\d{2}\b/u.test(name) || seen.has(key))
        return;
      seen.add(key);
      (billed ? lineup : headliners).push(name);
    }
    billed = true;
  }
  if (
    billed &&
    lineup.length &&
    dayCount === (Date.parse(range.endDate) - Date.parse(range.startDate)) / 86400000 + 1
  )
    return { headliners, lineup };
}

/** Prove both billing sequences from all closed, consecutive dated rows in the editorial article. */
export function readTextBill(
  html: CheerioAPI,
  range: Interval,
  authority: z.infer<typeof textBillAuthority>,
) {
  const section = html(authority.section);
  if (!usableEditorialBranch(html, section, range.year) || !section.closest("main").length) return;
  const title = section.find(authority.title);
  if (!usableEditorialBranch(html, title, range.year)) return;
  const heading = witnessText(html, title);
  const titlePrefix = forEdition(authority.titlePrefix, range.year);
  if (!heading?.startsWith(titlePrefix) || /\b20\d{2}\b/u.test(heading.slice(titlePrefix.length)))
    return;
  const paragraphs = section.find(authority.paragraphs);
  if (
    !paragraphs.length ||
    paragraphs.length > 32 ||
    paragraphs.filter("p").length !== paragraphs.length
  )
    return;
  const lines = readParagraphLines(html, paragraphs, range.year);
  if (!lines) return;
  const firstLine = forEdition(authority.firstLine, range.year);
  const starts = lines.flatMap(({ value }, index) => (value === firstLine ? [index] : []));
  const ends = lines.flatMap(({ value }, index) =>
    value.startsWith(authority.endPrefix) ? [index] : [],
  );
  const [start] = starts,
    [end] = ends;
  if (
    starts.length !== 1 ||
    ends.length !== 1 ||
    end <= start ||
    !lines[start].valid ||
    !lines[end].valid
  )
    return;
  if (lines.some(({ value }, index) => (index < start || index > end) && billDateLine.test(value)))
    return;
  const bill = calendarBill(lines.slice(start + 1, end), range, authority.weekdays);
  if (bill)
    return {
      ...bill,
      excerpt: `${heading} | ${firstLine} | ${range.startDate} – ${range.endDate}`,
    };
}
