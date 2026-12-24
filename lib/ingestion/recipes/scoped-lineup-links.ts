import type { CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible } from "./admission-evidence.ts";
import { calendarInterval } from "./closed-date-range.ts";
import { everyBranch, nestsWithinLimit, removeBranches } from "./page-branches.ts";
import { MAX_DOCUMENT_URL_LENGTH, MAX_FIELD_VALUES, type RecipeStep } from "./schema.ts";

type Rule = NonNullable<RecipeStep["lineupLinkInterval"]>;
type Selection = ReturnType<CheerioAPI>;
const text = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();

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

function readInterval(label: string, year: number, rule: Rule["dateLabel"]) {
  const suffix = rule.monthPrefix + rule.monthName + " " + year + (rule.afterYear ?? "");
  if (!label.endsWith(suffix)) return;
  const days = label.slice(0, -suffix.length).split(rule.daySeparator);
  if (days.length !== 2 || days.some((day) => !/^\d{1,2}$/.test(day))) return;
  const interval = calendarInterval(year, rule.monthNumber, Number(days[0]), Number(days[1]));
  if (interval) return { startDate: interval.startDate, endDate: interval.endDate };
}

export function readScopedLineupLinks(
  html: CheerioAPI,
  section: string,
  url: string,
  year: number,
  rule: Rule,
) {
  const scope = html(section);
  const note = readVisibleLineupText(html, scope.find(rule.continuationSelector));
  if (note !== text(rule.continuationText)) return;
  const dateNodes = html(rule.dateSelector).filter((_, node) => admissionVisible(html, html(node)));
  const calendar = readVisibleLineupText(html, dateNodes);
  const dates = calendar && readInterval(calendar, year, rule.dateLabel);
  if (!dates) return;

  const origin = new URL(url).origin;
  const paths = new Set<string>();
  const names = new Set<string>();
  const items: { value: string; url: string; href: string }[] = [];
  // Selecting below all containers at once would search nested ones again for every link.
  const containers = new Set<AnyNode>(scope.find(rule.linkContainer).toArray());
  const outsideContainers = new WeakMap<AnyNode, boolean>();
  const links = scope
    .find("a[href]")
    .filter(
      (_, node) =>
        !everyBranch(html(node).parent(), outsideContainers, (part) => !containers.has(part)),
    );
  if (!nestsWithinLimit(links)) return;
  for (const node of links.toArray()) {
    const anchor = html(node);
    if (!admissionVisible(html, anchor)) continue;
    const href = anchor.attr("href") ?? "";
    let target: URL;
    try {
      target = new URL(href, origin);
    } catch {
      return;
    }
    if (!target.pathname.startsWith(rule.artistPathPrefix)) continue;
    if (
      target.origin !== origin ||
      href.length > MAX_DOCUMENT_URL_LENGTH ||
      (href !== target.pathname && href !== origin + target.pathname) ||
      !/^[a-z0-9-]+\/?$/i.test(target.pathname.slice(rule.artistPathPrefix.length)) ||
      anchor.attr("aria-labelledby") !== undefined ||
      items.length >= MAX_FIELD_VALUES
    ) {
      return;
    }
    const content = anchor.clone();
    removeBranches(content.find("*").filter((_, child) => !admissionVisible(html, html(child))));
    const value = text(renderedTicketText(content));
    const ariaLabel = anchor.attr("aria-label");
    const key = value.toLowerCase();
    const path = target.pathname.replace(/\/$/, "").toLowerCase();
    if (
      !value ||
      value.length > 100 ||
      /[<>]|\p{Cc}|\b(?:tba|20\d{2})\b/iu.test(value) ||
      (ariaLabel !== undefined && text(ariaLabel) !== value) ||
      paths.has(path) ||
      names.has(key)
    ) {
      return;
    }
    paths.add(path);
    names.add(key);
    items.push({ value, url: target.href, href });
  }
  if (!items.length) return;
  return {
    scope: section,
    continuation: { selector: rule.continuationSelector, text: note },
    interval: { ...dates, cardCount: items.length, selector: rule.dateSelector },
    items,
  };
}
