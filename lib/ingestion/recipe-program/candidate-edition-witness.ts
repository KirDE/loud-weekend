import type { Cheerio, CheerioAPI } from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import type { calendarInterval } from "../recipes/closed-date-range.ts";
import { everyBranch, nestsWithinLimit, removeBranches } from "../recipes/page-branches.ts";

type Selection = ReturnType<CheerioAPI>;
type Interval = NonNullable<ReturnType<typeof calendarInterval>>;
const headings = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
const MAX_EDITION_HEADINGS = 500;
export const MAX_SCOPED_EVIDENCE_ELEMENTS = 500;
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
  removeBranches(copy.find("*").filter((_, node) => !admissionVisible(html, html(node))));
  return copy;
}

function namesOtherYear(label: string | undefined, editionYear: number) {
  return label?.match(/\b20\d{2}\b/gu)?.some((year) => Number(year) !== editionYear);
}

export function hasCurrentEditionMarkers(html: CheerioAPI, branch: Selection, editionYear: number) {
  return !branch
    .toArray()
    .some((node) =>
      ["aria-label", "data-edition", "data-edition-year", "data-year"].some((key) =>
        namesOtherYear(html(node).attr(key), editionYear),
      ),
    );
}

/** Check the reviewed region, its enclosing context and each individual credit branch for archive labels. */
export function hasCurrentLineupEdition(
  html: CheerioAPI,
  region: Cheerio<Element>,
  credits: ReadonlySet<AnyNode>,
  editionYear: number,
) {
  const enclosing = region.parentsUntil("main").add(region.closest("main"));
  const branches = [...credits].flatMap((node) => html(node).parentsUntil(region).toArray());
  const editionLabels = region
    .add(enclosing)
    .add(branches)
    .add([...credits]);
  if (!hasCurrentEditionMarkers(html, editionLabels, editionYear)) return false;
  const outsideCredits = new WeakMap<AnyNode, boolean>();
  const selected = region.find(headings).add(enclosing.children(headings));
  return (
    nestsWithinLimit(selected) &&
    selected.toArray().every((node) => {
      const heading = html(node);
      return (
        !everyBranch(heading, outsideCredits, (part) => !credits.has(part)) ||
        !admissionVisible(html, heading) ||
        !namesOtherYear(renderedTicketText(copyVisibleDescendants(html, heading)), editionYear)
      );
    })
  );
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
    nestsWithinLimit(selected) &&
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
