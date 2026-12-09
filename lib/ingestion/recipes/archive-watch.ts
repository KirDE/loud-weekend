import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import { admissionVisible } from "./admission-evidence.ts";
import type { RecipeStep } from "./schema.ts";

const MAX_INLINE_MARKER_BYTES = 64 * 1024;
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
  start_date: z.string(),
  end_date: z.string(),
});
const structuredEvent = z.object({
  "@context": z.enum(["https://schema.org", "https://schema.org/"]),
  "@type": z.literal("Festival"),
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
    ]),
  }),
]);

export type ArchiveWatchProof = z.infer<typeof archiveWatchProof>;
type Rule = NonNullable<RecipeStep["archiveWatch"]>;

function parseMarker(value: string, allowMissingBrace = false) {
  const raw = value.trim();
  if (!raw || Buffer.byteLength(raw, "utf8") > MAX_INLINE_MARKER_BYTES) return;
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

function readPath(root: unknown, path: Rule["embeddedPath"]) {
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

function heroYear(value: string, formats: Rule["heroFormat"]) {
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
): ArchiveWatchProof {
  const review = (reason: Extract<ArchiveWatchProof, { outcome: "review" }>["reason"]) =>
    ({ outcome: "review", reason }) as const;
  // Match the native archive gate, including new announcements in scripts and links.
  for (const marker of source.matchAll(/\b(20\d{2})\b/g)) {
    if (Number(marker[1]) >= expectedYear) return review("currentOrFutureMarker");
  }
  const scope = html(scopeSelector);
  if (scope.length !== 1 || !admissionVisible(html, scope)) return review("heroUnproven");
  const heroes = scope
    .find(heroSelector)
    .toArray()
    .flatMap((node) => {
      const hero = html(node);
      const venue = hero.next();
      if (
        !venue.is(rule.adjacentVenueSelector) ||
        !equal(venue.text(), rule.venueText) ||
        !admissionVisible(html, hero.add(venue)) ||
        !admissionVisible(html, hero.add(venue).find("*"))
      )
        return [];
      return [heroYear(hero.text(), rule.heroFormat)];
    });
  if (heroes.length !== 1 || !heroes[0]) return review("heroUnproven");
  const embedded = html(`[id="${rule.embeddedId}"]`);
  const marker =
    embedded.length === 1 && embedded.is('script[type="application/json"]')
      ? parseMarker(embedded.text())
      : undefined;
  const parsedState = archivedState.safeParse(readPath(marker?.value, rule.embeddedPath));
  if (!parsedState.success) return review("embeddedEditionUnproven");
  const state = parsedState.data;
  const stateYear = timestampYear(state.start_date);
  if (
    !stateYear ||
    timestampYear(state.end_date) !== stateYear ||
    !equal(state.name, `${rule.embeddedName} ${stateYear}`)
  )
    return review("embeddedEditionUnproven");

  const eventMarker = html('script[type="application/ld+json"]');
  const parsedMarker =
    eventMarker.length === 1 && parseMarker(eventMarker.text(), rule.recoverMissingEventBrace);
  const parsedEvent = structuredEvent.safeParse(parsedMarker ? parsedMarker.value : undefined);
  if (!parsedMarker || !parsedEvent.success || !equal(parsedEvent.data.name, rule.eventName))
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
