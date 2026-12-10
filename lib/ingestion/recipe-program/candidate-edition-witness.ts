import type { Cheerio, CheerioAPI } from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import type { calendarInterval } from "../recipes/closed-date-range.ts";

type Selection = ReturnType<CheerioAPI>;
type Interval = NonNullable<ReturnType<typeof calendarInterval>>;
const headings = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
const MAX_EDITION_HEADINGS = 500;
export const nonCreditMarkup =
  "nav, footer, form, aside, [role='navigation'], [role='contentinfo'], svg, audio, video, iframe, meta, link";

export function readLineupRegion(html: CheerioAPI, marker: string) {
  const region = html<Element, string>(marker);
  if (
    region.length === 1 &&
    region.closest("main").length &&
    region.closest("body").length &&
    !region.closest(nonCreditMarkup).length &&
    admissionVisible(html, region)
  )
    return region;
}

export function copyVisibleDescendants(html: CheerioAPI, selected: Selection) {
  const copy = selected.clone();
  copy
    .find("*")
    .filter((_, node) => !admissionVisible(html, html(node)))
    .remove();
  return copy;
}

/** Check the reviewed region, its enclosing context and each individual credit branch for archive labels. */
export function hasCurrentLineupEdition(
  html: CheerioAPI,
  region: Cheerio<Element>,
  credits: ReadonlySet<AnyNode>,
  editionYear: number,
) {
  const enclosing = region.parentsUntil("main");
  const branches = [...credits].flatMap((node) => html(node).parentsUntil(region).toArray());
  const editionLabels = region
    .add(enclosing)
    .add(region.closest("main"))
    .add(branches)
    .add([...credits]);
  const hasOtherYear = (label: string | undefined) =>
    label?.match(/\b20\d{2}\b/gu)?.some((year) => Number(year) !== editionYear);
  if (
    editionLabels
      .toArray()
      .some((node) =>
        ["aria-label", "data-edition", "data-edition-year", "data-year"].some((key) =>
          hasOtherYear(html(node).attr(key)),
        ),
      )
  )
    return false;
  return region
    .find(headings)
    .add(enclosing.children(headings))
    .toArray()
    .every((node) => {
      const heading = html(node);
      return (
        credits.has(node) ||
        heading
          .parents()
          .toArray()
          .some((parent) => credits.has(parent)) ||
        !admissionVisible(html, heading) ||
        !hasOtherYear(renderedTicketText(copyVisibleDescendants(html, heading)))
      );
    });
}

/** An independent complete heading can veto a different interval for the same edition. */
export function hasConsistentDateHeadings(
  html: CheerioAPI,
  expected: Interval,
  readInterval: (text: string) => Interval | undefined,
) {
  const selected = html("body").find(headings);
  return (
    selected.length <= MAX_EDITION_HEADINGS &&
    selected.toArray().every((node) => {
      const heading = html(node);
      if (!admissionVisible(html, heading)) return true;
      const interval = readInterval(renderedTicketText(copyVisibleDescendants(html, heading)));
      return (
        !interval ||
        interval.year !== expected.year ||
        (interval.startDate === expected.startDate && interval.endDate === expected.endDate)
      );
    })
  );
}
