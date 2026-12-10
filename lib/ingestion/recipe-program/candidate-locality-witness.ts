import { contains, load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible, htmlChildren } from "../recipes/admission-evidence.ts";
import { calendarInterval } from "../recipes/closed-date-range.ts";
import { readVisibleLineupText } from "../recipes/scoped-lineup-links.ts";
import type { FestivalCandidate } from "../types.ts";
import { copyVisibleDescendants } from "./candidate-edition-witness.ts";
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
const datePrefix = /^\d{1,2}\.\s*[–-]\s*\d{1,2}\./u;
const cityText = /^[\p{L}\p{N}][\p{L}\p{N} .’'()/-]{0,79}$/u;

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

function visibleText(html: CheerioAPI, selected: Selection) {
  const metadata = "svg, iframe, meta, link";
  if (selected.closest(metadata).length || selected.find(metadata).length) return;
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
) {
  const matching = html(site.scope);
  if (matching.length > MAX_REGION_MATCHES) return;
  const regions = matching.filter(
    (_, node) =>
      visibleText(html, htmlChildren(html(node), site.label.selector)) === site.label.text,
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
  const labelNode = htmlChildren(regions, site.label.selector).get(0)!;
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
  const html = load(document.body);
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
  const primary = readSite(html, rule.primary, "main");
  const supporting = readSite(html, rule.corroborating, "footer");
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

  const statements = html("body").find('p,h1,h2,h3,h4,h5,h6,[role="heading"]');
  if (
    statements.length > MAX_VISIBLE_DATE_STATEMENTS ||
    statements.toArray().some((node) => {
      const statement = html(node);
      if (!admissionVisible(html, statement)) return false;
      const rendered = text(renderedTicketText(copyVisibleDescendants(html, statement)));
      if (!datePrefix.test(rendered) || rendered === primary.statement) return false;
      if (statement.is("p")) return true;
      const dates = readDottedRange(rendered);
      return (
        dates?.startDate !== proof.interval.startDate || dates.endDate !== proof.interval.endDate
      );
    })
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
