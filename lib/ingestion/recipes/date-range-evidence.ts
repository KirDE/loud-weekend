import { contains, type CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible, namedCalendarRange } from "./admission-evidence.ts";
import { withLabel } from "./page-branches.ts";

export const closedDateStatementFormats = [
  "englishOrdinalRange",
  "englishDottedRange",
  "englishInclusiveRange",
  "englishMonthDayChain",
  "englishDayList",
  "spanishNamedMonthRange",
] as const;
type Statement = { template: string; format: (typeof closedDateStatementFormats)[number] };
type VisibleStatement = Statement & {
  scope?: { selector: string; label?: { selector: string; text: string } };
};
type Rule = {
  primary: VisibleStatement;
  corroboration?: Array<
    (VisibleStatement & { kind: "visible"; selector: string }) | (Statement & { kind: "title" })
  >;
};
type Selection = ReturnType<CheerioAPI>;
const text = (value: string) => value.normalize("NFC").trim().replace(/\s+/gu, " ");
const MAX_STATEMENT_LENGTH = 1_200;
const MAX_SCOPE_MATCHES = 32;
const MAX_NAMED_RANGE_DAYS = 14;
const spanishMonths = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];

function ordinalSuffix(day: number) {
  if (day >= 11 && day <= 13) return "th";
  return ["th", "st", "nd", "rd"][day % 10] ?? "th";
}

function consecutiveRange(year: number, month: string, days: number[]) {
  if (days.some((day, index) => day !== days[0] + index)) return;
  return namedCalendarRange(year, month, days[0], days[days.length - 1]);
}

function spanishNamedRange(value: string, year: number) {
  const parts =
    /^(\d{1,2}) (?:de )?([a-z]+)\s*[-–—]\s*(\d{1,2}) (?:de )?([a-z]+) (?:de )?(20\d{2})$/i.exec(
      value,
    );
  if (!parts || Number(parts[5]) !== year) return;
  const [, first, firstMonth, last, lastMonth] = parts;
  const month = spanishMonths.indexOf(firstMonth.toLowerCase()) + 1;
  const endMonth = spanishMonths.indexOf(lastMonth.toLowerCase()) + 1;
  const day = (part: string, month: number) =>
    `${year}-${String(month).padStart(2, "0")}-${part.padStart(2, "0")}`;
  const startDate = day(first, month);
  const endDate = day(last, endMonth);
  if (
    !isCalendarDate(startDate) ||
    !isCalendarDate(endDate) ||
    startDate > endDate ||
    Date.parse(endDate) - Date.parse(startDate) > MAX_NAMED_RANGE_DAYS * 86_400_000
  )
    return;
  return { startDate, endDate, year, month };
}

function calendarRange(value: string, year: number, format: Statement["format"]) {
  switch (format) {
    case "spanishNamedMonthRange":
      return spanishNamedRange(value, year);
    case "englishOrdinalRange": {
      const parts = /^(\d{1,2})(st|nd|rd|th)\s*[-–—]\s*(\d{1,2})(st|nd|rd|th) ([a-z]+)$/i.exec(
        value,
      );
      if (!parts) return;
      const [, first, firstSuffix, last, lastSuffix, month] = parts;
      if (
        firstSuffix.toLowerCase() !== ordinalSuffix(Number(first)) ||
        lastSuffix.toLowerCase() !== ordinalSuffix(Number(last))
      )
        return;
      return namedCalendarRange(year, month, Number(first), Number(last));
    }
    case "englishDottedRange": {
      const parts = /^(\d{1,2})\.\s*[-–—]\s*(\d{1,2})\. ([a-z]+)$/i.exec(value);
      if (parts) return namedCalendarRange(year, parts[3], Number(parts[1]), Number(parts[2]));
      return;
    }
    case "englishInclusiveRange": {
      const parts = /^(\d{1,2}) (?:through|to) (\d{1,2}) ([a-z]+)$/i.exec(value);
      if (parts) return namedCalendarRange(year, parts[3], Number(parts[1]), Number(parts[2]));
      return;
    }
    case "englishMonthDayChain": {
      const parts = /^([a-z]+) (\d{1,2}(?:-\d{1,2}){1,7})$/i.exec(value);
      if (parts) return consecutiveRange(year, parts[1], parts[2].split("-").map(Number));
      return;
    }
    case "englishDayList": {
      const parts = /^(\d{1,2}(?:, \d{1,2}){0,6}) and (\d{1,2}) ([a-z]+)$/i.exec(value);
      if (parts)
        return consecutiveRange(year, parts[3], [...parts[1].split(", "), parts[2]].map(Number));
    }
  }
}

export function readClosedDateStatement(value: string, { template, format }: Statement) {
  const [before, between, after] = template.split(/\{year\}|\{range\}/);
  if (!value.startsWith(before) || !value.endsWith(after)) return;
  const framed = value.slice(before.length, value.length - after.length);
  const yearFirst = template.indexOf("{year}") < template.indexOf("{range}");
  const boundary = yearFirst ? 4 : framed.length - between.length - 4;
  if (boundary < 0 || framed.slice(boundary, boundary + between.length) !== between) return;
  const year = yearFirst ? framed.slice(0, 4) : framed.slice(-4);
  const range = yearFirst ? framed.slice(boundary + between.length) : framed.slice(0, boundary);
  if (/^[1-9]\d{3}$/.test(year)) return calendarRange(range, Number(year), format);
}

function visibleText(html: CheerioAPI, selected: Selection) {
  if (selected.length !== 1 || !admissionVisible(html, selected.add(selected.find("*")))) return;
  const statement = text(renderedTicketText(selected));
  if (statement && statement.length <= MAX_STATEMENT_LENGTH) return statement;
}

function scopedSelection(html: CheerioAPI, selector: string, scope?: VisibleStatement["scope"]) {
  if (!scope) return html(selector);
  const candidates = html(scope.selector);
  if (candidates.length > MAX_SCOPE_MATCHES) return;
  const { label } = scope;
  const matched = label
    ? withLabel(
        candidates,
        (region) => region.find(label.selector),
        label.text,
        (found) => visibleText(html, found) === text(label.text),
      )
    : candidates;
  if (matched.length === 1 && admissionVisible(html, matched)) return matched.find(selector);
}

/** Every declared witness must cover a disjoint DOM subtree and establish the same complete range. */
export function readDateRangeEvidence(html: CheerioAPI, primarySelector: string, rule: Rule) {
  const witnesses = [
    { ...rule.primary, kind: "visible" as const, selector: primarySelector },
    ...(rule.corroboration ?? []),
  ];
  const observed = [];
  const nodes: AnyNode[] = [];
  for (const witness of witnesses) {
    const selector = witness.kind === "title" ? "head > title" : witness.selector;
    const selected =
      witness.kind === "title" ? html("title") : scopedSelection(html, selector, witness.scope);
    if (!selected || selected.length !== 1) return;
    const [node] = selected;
    if (nodes.some((other) => other === node || contains(node, other) || contains(other, node)))
      return;
    if (witness.kind === "title" ? !selected.parent().is("head") : !selected.closest("body").length)
      return;
    const statement = visibleText(html, selected);
    const range = statement && readClosedDateStatement(statement, witness);
    if (!range) return;
    nodes.push(node);
    observed.push({
      range,
      locator: {
        kind: witness.kind,
        selector,
        ...(witness.kind === "visible" && witness.scope && { scope: witness.scope }),
        statement,
      },
    });
  }
  const { range } = observed[0];
  if (
    observed.some(
      (item) => item.range.startDate !== range.startDate || item.range.endDate !== range.endDate,
    )
  )
    return;
  return { range, witnesses: observed.map(({ locator }) => locator) };
}
