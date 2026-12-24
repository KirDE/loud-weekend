import type { CheerioAPI } from "cheerio";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import { admissionVisible, htmlChildren } from "./admission-evidence.ts";
import { nestsWithinLimit, removeBranches, withCompactText } from "./page-branches.ts";
import { MAX_DOCUMENT_URL_LENGTH, MAX_FIELD_VALUES, type RecipeStep } from "./schema.ts";

type Selection = ReturnType<CheerioAPI>;
type Rule = NonNullable<RecipeStep["linkedLineup"]>;

const normalized = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim();
const statedBilling = (name: string) => name.toLowerCase().replace(/\b(?:ft|feat)\./g, "featuring");
const weekday = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const calendarPattern = /^(\d{1,2})[-–](\d{1,2})\.(\d{2})\.(\d{4})$/;

function visibleText(html: CheerioAPI, selected: Selection) {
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
  return normalized(selected.text());
}

function readAnnouncementDates(heading: string, calendar: string, year: number, rule: Rule) {
  if (!heading.startsWith(rule.headingBeforeDates)) return;
  const evidence = heading.slice(rule.headingBeforeDates.length);
  const marker = evidence.indexOf(rule.headingAfterDates);
  if (marker < 1) return;
  const headingDates = /^(\d{1,2})[-–](\d{1,2}) (\p{L}+) (\d{4})$/u.exec(evidence.slice(0, marker));
  const calendarDates = calendarPattern.exec(calendar);
  if (!headingDates || !calendarDates) return;

  const [, first, last, monthName, observedYear] = headingDates;
  const [, printedFirst, printedLast, month, printedYear] = calendarDates;
  if (
    monthName !== rule.month.name ||
    Number(month) !== rule.month.number ||
    Number(observedYear) !== year ||
    printedYear !== observedYear ||
    Number(printedFirst) !== Number(first) ||
    Number(printedLast) !== Number(last) ||
    Number(last) < Number(first) ||
    Number(last) - Number(first) > 7
  ) {
    return;
  }
  const startDate = `${year}-${month}-${first.padStart(2, "0")}`;
  const endDate = `${year}-${month}-${last.padStart(2, "0")}`;
  if (!isCalendarDate(startDate) || !isCalendarDate(endDate)) return;

  const claim = evidence.slice(marker + rule.headingAfterDates.length);
  return { startDate, endDate, claim, month, first: Number(first), last: Number(last) };
}

function readArtist(
  html: CheerioAPI,
  anchor: Selection,
  url: URL,
  year: number,
  dates: NonNullable<ReturnType<typeof readAnnouncementDates>>,
) {
  if (!admissionVisible(html, anchor) || anchor.attr("aria-labelledby") !== undefined) return;
  const accessibleLabel = anchor.attr("aria-label") ?? null;
  let value: string | undefined;
  if (accessibleLabel !== null) {
    if (accessibleLabel.length > 120) return;
    const parts = /^(.+), (SUN|MON|TUE|WED|THU|FRI|SAT) (\d{2})\.(\d{2})$/.exec(accessibleLabel);
    if (!parts) return;
    const day = Number(parts[3]);
    if (
      parts[4] !== dates.month ||
      day < dates.first ||
      day > dates.last ||
      weekday[new Date(Date.UTC(year, Number(dates.month) - 1, day)).getUTCDay()] !== parts[2]
    ) {
      return;
    }
    value = normalized(parts[1]);
  } else {
    const content = anchor.clone();
    removeBranches(content.find("*").filter((_, node) => !admissionVisible(html, html(node))));
    value = normalized(content.text());
  }
  if (
    !value ||
    value.length > 100 ||
    /[<>]|&(?:#[^;\s]+|[a-z][a-z0-9]+);|\p{C}|\b(?:tba|20\d{2})\b/iu.test(value)
  ) {
    return;
  }
  return { value, url: url.href, href: anchor.attr("href")!, accessibleLabel };
}

export function readLinkedLineup(html: CheerioAPI, sourceUrl: string, year: number, rule: Rule) {
  const source = new URL(sourceUrl);
  const canonical = html('head > link[rel~="canonical" i]');
  const canonicalHref = canonical.attr("href");
  const scope = html(rule.scope);
  if (
    canonical.length !== 1 ||
    html('link[rel~="canonical" i]').length !== 1 ||
    (canonicalHref !== sourceUrl &&
      !(source.pathname === "/" && canonicalHref === source.origin)) ||
    html("base[href]").length ||
    scope.length !== 1
  ) {
    return;
  }
  const heading = visibleText(html, htmlChildren(scope, rule.headingSelector));
  const dated = withCompactText(html(rule.calendarSelector), (text) => calendarPattern.test(text));
  const links = scope.find("a[href]");
  if (!nestsWithinLimit(dated) || !nestsWithinLimit(links)) return;
  const calendars = dated.filter((_, node) => calendarPattern.test(normalized(html(node).text())));
  const calendar = visibleText(html, calendars);
  if (!heading || !calendar) return;
  const dates = readAnnouncementDates(heading, calendar, year, rule);
  if (!dates) return;

  const ticketsUrl = source.origin + rule.ticketsPath;
  const tickets = links.filter((_, node) =>
    [rule.ticketsPath, ticketsUrl].includes(html(node).attr("href") ?? ""),
  );
  if (tickets.length !== 1 || !admissionVisible(html, tickets)) return;

  const artists = new Map<string, NonNullable<ReturnType<typeof readArtist>>>();
  const targets = new Set<string>();
  for (const node of links.toArray()) {
    const anchor = html(node);
    const href = anchor.attr("href") ?? "";
    let url: URL;
    try {
      url = new URL(href, source);
    } catch {
      return;
    }
    if (!url.pathname.startsWith(rule.artistPathPrefix)) continue;
    if (
      url.origin !== source.origin ||
      href.length > MAX_DOCUMENT_URL_LENGTH ||
      (href !== url.pathname && href !== source.origin + url.pathname) ||
      !/^[a-z0-9-]+$/.test(url.pathname.slice(rule.artistPathPrefix.length)) ||
      targets.has(url.href) ||
      artists.size >= MAX_FIELD_VALUES
    ) {
      return;
    }
    const artist = readArtist(html, anchor, url, year, dates);
    if (!artist) return;
    const key = statedBilling(artist.value);
    if (artists.has(key)) return;
    targets.add(url.href);
    artists.set(key, artist);
  }
  const claim = dates.claim.split(", ").map(statedBilling);
  const names = [...artists.keys()];
  if (
    !names.length ||
    claim.length !== names.length ||
    claim.some((name, i) => name !== names[i])
  ) {
    return;
  }
  return {
    assertion: "additive" as const,
    scope: rule.scope,
    startDate: dates.startDate,
    endDate: dates.endDate,
    ticketsUrl,
    items: [...artists.values()],
  };
}
