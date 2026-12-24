import type { CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { z } from "zod";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible } from "./admission-evidence.ts";
import { supportsCaptureFormat } from "./capture.ts";
import { containsNewMediaYear, mediaArchiveScanText, readMediaArchive } from "./media-archive.ts";
import { everyBranch, nestsWithinLimit, withFoldedText } from "./page-branches.ts";
import { readReviewedRecap } from "./reviewed-recap.ts";
import type { RecipeStep } from "./schema.ts";

const MAX_INLINE_MARKER_BYTES = 64 * 1024;
const MAX_MEDIA_JSON_MARKERS = 32;
const plain = (value: string) => value.normalize("NFC").trim().replace(/\s+/gu, " ");
const equal = (first: string, second: string) =>
  plain(first).toLowerCase() === plain(second).toLowerCase();
const sameMonth = [
  ["january", "januar"],
  ["february", "februar"],
  ["march", "märz"],
  ["april", "april"],
  ["may", "mai"],
  ["june", "juni"],
  ["july", "juli"],
  ["august", "august"],
  ["september", "september"],
  ["october", "oktober"],
  ["november", "november"],
  ["december", "dezember"],
];
const archivedState = z.object({
  published: z.literal(true),
  name: z.string().max(250),
  startDate: z.string(),
  endDate: z.string(),
});
const structuredEvent = z.object({
  "@context": z.enum(["https://schema.org", "https://schema.org/"]),
  "@type": z.string(),
  name: z.string().max(250),
  startDate: z.string(),
  endDate: z.string(),
});

export const archiveWatchProof = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("archive"),
    observedYear: z.int().min(2000).max(2099),
    recoveredEventBrace: z.boolean(),
  }),
  z.strictObject({
    outcome: z.literal("review"),
    reason: z.enum([
      "currentOrFutureMarker",
      "heroUnproven",
      "embeddedEditionUnproven",
      "structuredEditionUnproven",
      "editionYearsDisagree",
      "mediaCohortUnproven",
      "newsEditionUnproven",
    ]),
  }),
]);

export type ArchiveWatchProof = z.infer<typeof archiveWatchProof>;
type Rule = NonNullable<RecipeStep["archiveWatch"]>;
type StructuredRule = Exclude<Rule, { kind: string }>;

function parseMarker(
  value: string,
  { allowMissingBrace = false, maxBytes }: { allowMissingBrace?: boolean; maxBytes?: number } = {},
) {
  const raw = value.trim();
  // Keep the original bounds for existing recipes. The opt-in bounds the entire embedded marker.
  const measured = maxBytes === undefined ? raw : value;
  if (!raw || Buffer.byteLength(measured, "utf8") > (maxBytes ?? MAX_INLINE_MARKER_BYTES)) return;
  try {
    return { value: JSON.parse(raw) as unknown, recovered: false };
  } catch {
    if (!allowMissingBrace || !raw.startsWith("{")) return;
    try {
      return { value: JSON.parse(raw + "}") as unknown, recovered: true };
    } catch {
      return;
    }
  }
}

const activeBranches = new WeakMap<AnyNode, boolean>();

function activeScript(html: CheerioAPI, marker: ReturnType<CheerioAPI>, selector: string) {
  if (marker.length !== 1 || !marker.is(selector)) return false;
  const active = (node: AnyNode) => !html(node).is("template,noscript,[inert]");
  return everyBranch(marker, activeBranches, active, true);
}

function containsNewYear(text: string, expectedYear: number) {
  for (const marker of text.matchAll(/\b(20\d{2}|2100)\b/g)) {
    if (Number(marker[1]) >= expectedYear) return true;
  }
  return false;
}

function mediaJsonReview(html: CheerioAPI, hasCurrentYear: (text: string) => boolean) {
  const scripts = html("script[type]").filter((_, node) => {
    const script = html(node);
    const mime = (script.attr("type") ?? "").split(";", 1)[0].trim().toLowerCase();
    return supportsCaptureFormat(mime, "json") && activeScript(html, script, "script");
  });
  if (scripts.length > MAX_MEDIA_JSON_MARKERS) return "embeddedEditionUnproven";
  for (const node of scripts.toArray()) {
    const raw = html(node).text();
    if (!parseMarker(raw)) return "embeddedEditionUnproven";
    // Scan validated strings individually so repeated JSON keys cannot hide an earlier marker.
    for (const [literal] of raw.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
      if (literal.includes("\\u") && hasCurrentYear(JSON.parse(literal)))
        return "currentOrFutureMarker";
    }
  }
}

function readPath(root: unknown, path: StructuredRule["embeddedPath"]) {
  return path.reduce<unknown>((node, key) => {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, key)) return;
    return (node as Record<string | number, unknown>)[key];
  }, root);
}

function timestampYear(value: string) {
  const date = value.slice(0, 10);
  return /^20\d{2}-\d{2}-\d{2}T/.test(value) &&
    isCalendarDate(date) &&
    Number.isFinite(Date.parse(value))
    ? Number(value.slice(0, 4))
    : undefined;
}

function heroYear(value: string, formats: StructuredRule["heroFormat"]) {
  for (const format of formats) {
    const english = format === "englishMonthFirst";
    const marker = english
      ? /^([a-z]+) (\d{1,2})\s*[-–—]\s*(\d{1,2}),\s*(20\d{2})$/i
      : /^(\d{1,2})\.\s*[-–—]\s*(\d{1,2})\.\s*([a-zä]+)\s+(20\d{2})$/i;
    const match = marker.exec(plain(value));
    if (!match) continue;
    const [, first, second, third, year] = match;
    const [monthText, from, to] = english ? [first, second, third] : [third, first, second];
    const month =
      sameMonth.findIndex((names) => names[english ? 0 : 1] === monthText.toLowerCase()) + 1;
    if (!month || Number(from) > Number(to)) continue;
    const date = (day: string) =>
      `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
    if (isCalendarDate(date(from)) && isCalendarDate(date(to))) return Number(year);
  }
}

/** Prove only an older edition year. Any disagreement remains a healthy manual review. */
export function readArchiveWatch(
  html: CheerioAPI,
  source: string,
  scopeSelector: string,
  heroSelector: string,
  rule: Rule,
  expectedYear: number,
  route: { url: string; exactCanonical: boolean },
): ArchiveWatchProof {
  const review = (reason: Extract<ArchiveWatchProof, { outcome: "review" }>["reason"]) =>
    ({ outcome: "review", reason }) as const;
  // Keep raw scripts and links, decoded markup, and rendered inline text as separate witnesses.
  const rendered = () => renderedTicketText(html("body"));
  if ("kind" in rule) {
    const hasCurrentYear = (text: string) =>
      rule.kind === "mediaCohort"
        ? containsNewYear(text, expectedYear) ||
          containsNewMediaYear(text, rule.filenamePrefix, expectedYear)
        : [...text.matchAll(/(?<!\d)(20\d{2}|2100)(?!\d)/g)].some(
            ([, year]) => Number(year) >= expectedYear,
          );
    const markers = [mediaArchiveScanText(source), mediaArchiveScanText(html.html()), rendered()];
    if (markers.some(hasCurrentYear)) return review("currentOrFutureMarker");
    const jsonReview = mediaJsonReview(html, hasCurrentYear);
    if (jsonReview) return review(jsonReview);
    return rule.kind === "mediaCohort"
      ? readMediaArchive(html, route, scopeSelector, heroSelector, rule, expectedYear)
      : readReviewedRecap(html, route, scopeSelector, heroSelector, rule, expectedYear);
  }
  if (
    containsNewYear(source, expectedYear) ||
    containsNewYear(html.html(), expectedYear) ||
    containsNewYear(rendered(), expectedYear)
  )
    return review("currentOrFutureMarker");
  const scope = html(scopeSelector);
  if (scope.length !== 1 || !admissionVisible(html, scope)) return review("heroUnproven");
  const venues = withFoldedText(
    scope.find(heroSelector).next(rule.adjacentVenueSelector),
    rule.venueText,
  );
  const candidates = venues.prev();
  if (!nestsWithinLimit(venues.add(candidates))) return review("heroUnproven");
  const heroes = candidates.toArray().flatMap((node) => {
    const hero = html(node);
    const venue = hero.next();
    if (
      !equal(venue.text(), rule.venueText) ||
      !admissionVisible(html, hero.add(venue)) ||
      !admissionVisible(html, hero.add(venue).find("*"))
    )
      return [];
    return [heroYear(hero.text(), rule.heroFormat)];
  });
  if (heroes.length !== 1 || !heroes[0]) return review("heroUnproven");
  const embedded = html(`[id="${rule.embeddedId}"]`);
  const marker = activeScript(html, embedded, 'script[type="application/json"]')
    ? parseMarker(embedded.text(), { maxBytes: rule.embeddedMaxBytes })
    : undefined;
  const embeddedEdition = readPath(marker?.value, rule.embeddedPath);
  const parsedState = archivedState.safeParse(
    Object.fromEntries(
      Object.entries(rule.embeddedFields).map(([field, key]) => [
        field,
        readPath(embeddedEdition, [key]),
      ]),
    ),
  );
  if (!parsedState.success) return review("embeddedEditionUnproven");
  const state = parsedState.data;
  const stateYear = timestampYear(state.startDate);
  if (
    !stateYear ||
    timestampYear(state.endDate) !== stateYear ||
    !equal(state.name, `${rule.embeddedName} ${stateYear}`)
  )
    return review("embeddedEditionUnproven");

  const eventMarker = html('script[type="application/ld+json"]');
  const parsedMarker =
    activeScript(html, eventMarker, "script") &&
    parseMarker(eventMarker.text(), { allowMissingBrace: rule.recoverMissingEventBrace });
  const parsedEvent = structuredEvent.safeParse(parsedMarker ? parsedMarker.value : undefined);
  if (
    !parsedMarker ||
    !parsedEvent.success ||
    parsedEvent.data["@type"] !== rule.eventType ||
    !equal(parsedEvent.data.name, rule.eventName)
  )
    return review("structuredEditionUnproven");
  const eventYear = timestampYear(parsedEvent.data.startDate);
  if (!eventYear || timestampYear(parsedEvent.data.endDate) !== eventYear)
    return review("structuredEditionUnproven");
  if (heroes[0] !== stateYear || eventYear !== stateYear) return review("editionYearsDisagree");
  return {
    outcome: "archive",
    observedYear: stateYear,
    recoveredEventBrace: parsedMarker.recovered,
  };
}
