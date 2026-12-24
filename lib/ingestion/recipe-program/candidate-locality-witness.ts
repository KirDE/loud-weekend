import { contains, type CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { z } from "zod";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible, htmlChildren } from "../recipes/admission-evidence.ts";
import { calendarInterval } from "../recipes/closed-date-range.ts";
import {
  everyBranch,
  isInside,
  loadPage,
  nestsWithinLimit,
  removeBranches,
  withCompactText,
  withLabel,
} from "../recipes/page-branches.ts";
import { readVisibleLineupText } from "../recipes/scoped-lineup-links.ts";
import type { FestivalCandidate } from "../types.ts";
import {
  copyVisibleDescendants,
  hasCurrentEditionMarkers,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
} from "./candidate-edition-witness.ts";
import { programEvidenceLocator } from "./evidence.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

type Selection = ReturnType<CheerioAPI>;
const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}<>]+$/u);
const witnessSite = z.strictObject({
  scope: programEvidenceLocator,
  label: z.strictObject({ selector: programEvidenceLocator, text: label }),
  statement: programEvidenceLocator,
});
export const visibleLocalityAuthority = z.strictObject({
  title: label,
  format: z.literal("germanDottedDayRange"),
  separator: z
    .string()
    .max(12)
    .regex(/^ [^\p{L}\p{N}\s\p{Cc}<>]+ $/u),
  primary: witnessSite,
  corroborating: witnessSite,
});
export const visibleLocalityProof = z.strictObject({
  document: z.literal("entry"),
  kind: z.literal("visibleLocality"),
});
export const localityCandidateFields = ["startDate", "endDate", "city"] as const;

const MAX_REGION_MATCHES = 32;
const MAX_VISIBLE_DATE_STATEMENTS = 500;
const germanMonths = [
  "Januar",
  "Februar",
  "März",
  "April",
  "Mai",
  "Juni",
  "Juli",
  "August",
  "September",
  "Oktober",
  "November",
  "Dezember",
];
const text = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();
const cityText = /^[\p{L}\p{N}][\p{L}\p{N} .’'()/-]{0,79}$/u;
const metadata = "svg, iframe, meta, link";

function readDottedRange(value: string) {
  const parts = /^(\d{1,2})\.\s*[–-]\s*(\d{1,2})\. ([\p{L}]+) (20\d{2})$/u.exec(value);
  if (!parts) return;
  const [, start, end, monthName, year] = parts;
  const month = germanMonths.indexOf(monthName) + 1;
  if (month && Number(start) < Number(end))
    return calendarInterval(Number(year), month, Number(start), Number(end));
}

function readDateAndCity(statement: string, separator: string) {
  const [date, city, rest] = statement.split(separator);
  if (!city || rest !== undefined || !cityText.test(city)) return;
  const interval = readDottedRange(date);
  if (interval) return { interval, city };
}

type DateAndCity = NonNullable<ReturnType<typeof readDateAndCity>>;

function sameInterval(left: DateAndCity["interval"], right: DateAndCity["interval"]) {
  return left.startDate === right.startDate && left.endDate === right.endDate;
}

function visibleStatement(html: CheerioAPI, selected: Selection) {
  if (isInside(html, selected, metadata) || !admissionVisible(html, selected)) return;
  const copy = copyVisibleDescendants(html, selected);
  removeBranches(copy.find(metadata));
  return text(renderedTicketText(copy));
}

function hasConsistentSite(
  html: CheerioAPI,
  region: Selection,
  proof: DateAndCity,
  separator: string,
) {
  const descendants = region.find("*");
  if (descendants.length > MAX_SCOPED_EVIDENCE_ELEMENTS) return false;
  // A range with its city is short and starts with a day.
  const dated = withCompactText(
    descendants.add(region),
    (value) => /^\d.{0,199}$/u.test(value),
    (node) => admissionVisible(html, html(node)) && !isInside(html, html(node), metadata),
  );
  return dated.toArray().every((node) => {
    const statement = visibleStatement(html, html(node));
    if (!statement) return true;
    const other = readDateAndCity(statement, separator);
    const dates = other?.interval ?? readDottedRange(statement);
    return !dates || (sameInterval(proof.interval, dates) && (!other || proof.city === other.city));
  });
}

function hasConsistentPageStatements(html: CheerioAPI, proof: DateAndCity, separator: string) {
  const statements = html("body").find('p,h1,h2,h3,h4,h5,h6,[role="heading"]');
  if (statements.length > MAX_VISIBLE_DATE_STATEMENTS || !nestsWithinLimit(statements))
    return false;
  const current = new WeakMap<AnyNode, boolean>();
  return statements.toArray().every((node) => {
    const selected = html(node);
    if (isInside(html, selected, "details, aside, nav, [role='navigation']")) return true;
    const statement = visibleStatement(html, selected);
    if (!statement) return true;
    const datedCity = readDateAndCity(statement, separator);
    const dates = datedCity?.interval ?? readDottedRange(statement);
    return (
      !dates ||
      dates.year !== proof.interval.year ||
      !everyBranch(selected, current, (part) => {
        const branch = html(part);
        return branch.is("html") || hasCurrentEditionMarkers(html, branch, proof.interval.year);
      }) ||
      (sameInterval(proof.interval, dates) && (!datedCity || proof.city === datedCity.city))
    );
  });
}

function visibleText(html: CheerioAPI, selected: Selection) {
  if (selected.length !== 1 || selected.closest(metadata).length || selected.find(metadata).length)
    return;
  const value = readVisibleLineupText(html, selected, renderedTicketText);
  const aria = selected.attr("aria-label");
  if (
    value &&
    selected.attr("aria-labelledby") === undefined &&
    (aria === undefined || text(aria) === value)
  )
    return value;
}

function readSite(
  html: CheerioAPI,
  site: z.infer<typeof witnessSite>,
  landmark: "main" | "footer",
  editionYear: number,
) {
  const matching = html(site.scope);
  if (matching.length > MAX_REGION_MATCHES) return;
  const regions = withLabel(
    matching,
    (region) => htmlChildren(region, site.label.selector),
    site.label.text,
    (label) => visibleText(html, label) === site.label.text,
  );
  const region = regions.get(0);
  if (
    regions.length !== 1 ||
    !region ||
    !regions.closest("body").length ||
    !regions.closest(landmark).length ||
    regions.closest("nav, aside, form, [role='navigation']").length ||
    (landmark === "main" && regions.closest("footer").length)
  )
    return;
  const label = htmlChildren(regions, site.label.selector);
  const labelNode = label.get(0)!;
  const selected = htmlChildren(regions, site.statement);
  const statement = visibleText(html, selected);
  const statementNode = selected.get(0);
  if (
    !statement ||
    !statementNode ||
    statementNode === labelNode ||
    contains(statementNode, labelNode) ||
    contains(labelNode, statementNode)
  )
    return;
  const textDescendants = withCompactText(label.find("*").add(selected.find("*")), Boolean);
  const branches = label
    .add(selected)
    .add(label.parentsUntil("html"))
    .add(selected.parentsUntil("html"))
    .add(textDescendants);
  if (!hasCurrentEditionMarkers(html, branches, editionYear)) return;
  return { region, statement };
}

function exactLink(identity: Selection, key: "href" | "content", expected: string) {
  return (
    identity.length === 0 ||
    (identity.length === 1 && identity.parent().is("head") && identity.attr(key) === expected)
  );
}

/** Re-read both visible date and city claims from independent locations in the approved document. */
export function readVisibleLocalityWitness(
  document: RecipeProgramDocument,
  candidate: FestivalCandidate,
  rule: z.infer<typeof visibleLocalityAuthority>,
  editionYear: number,
) {
  const html = loadPage(document.body);
  const title = html("title");
  const observedTitle = text(title.text());
  const titleYears = observedTitle.match(/\b20\d{2}\b/gu);
  if (
    title.length !== 1 ||
    !title.parent().is("head") ||
    !admissionVisible(html, title) ||
    observedTitle !== rule.title ||
    titleYears?.length !== 1 ||
    Number(titleYears[0]) !== editionYear ||
    html("base[href]").length ||
    !exactLink(html('link[rel~="canonical" i]'), "href", document.url) ||
    !exactLink(html('meta[property="og:url" i]'), "content", document.url)
  )
    return;
  const primary = readSite(html, rule.primary, "main", editionYear);
  const supporting = readSite(html, rule.corroborating, "footer", editionYear);
  if (
    !primary ||
    !supporting ||
    primary.statement !== supporting.statement ||
    primary.region === supporting.region ||
    contains(primary.region, supporting.region) ||
    contains(supporting.region, primary.region)
  )
    return;
  const proof = readDateAndCity(primary.statement, rule.separator);
  if (
    !proof ||
    proof.interval.year !== editionYear ||
    candidate.startDate !== proof.interval.startDate ||
    candidate.endDate !== proof.interval.endDate ||
    candidate.city !== proof.city
  )
    return;

  if (
    !hasConsistentSite(html, html(primary.region), proof, rule.separator) ||
    !hasConsistentSite(html, html(supporting.region), proof, rule.separator) ||
    !hasConsistentPageStatements(html, proof, rule.separator)
  )
    return;

  const excerpt = [
    observedTitle,
    rule.primary.label.text,
    primary.statement,
    rule.corroborating.label.text,
    supporting.statement,
  ].join(" | ");
  return { startDate: excerpt, endDate: excerpt, city: excerpt };
}
