import type { CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { z } from "zod";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import { englishMonths, htmlChildren } from "../recipes/admission-evidence.ts";
import { programCaptureInputSchema, sha256Text, type Capture } from "../recipes/capture.ts";
import { everyBranch, loadPage, nestsWithinLimit } from "../recipes/page-branches.ts";
import {
  normalizeRecipeText,
  RecipeReplayError,
  type LineupObservation,
} from "../recipes/replay.ts";
import { MAX_FIELD_VALUES, recipeBinding, recipeRevision } from "../recipes/schema.ts";
import { programEvidenceLocator } from "./evidence.ts";

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const yearAffix = z
  .string()
  .max(80)
  .regex(/^[^\p{N}\p{C}]*$/u);
const yearAffixes = z
  .strictObject({ before: yearAffix, after: yearAffix })
  .refine(({ before, after }) => Boolean((before + after).trim()));
// The stored digest covers this key order.
const cardStep = z.strictObject({
  id,
  access: z.strictObject({ kind: z.literal("entry") }),
  format: z.literal("html"),
  required: z.literal(true).optional(),
  section: programEvidenceLocator,
  edition: z.strictObject({
    kind: z.literal("html"),
    selector: programEvidenceLocator,
    yearAffixes,
  }),
  lineupCardInterval: z.strictObject({
    titleAffixes: yearAffixes,
    groupSelector: programEvidenceLocator,
    cardSelector: programEvidenceLocator.refine((value) => !value.includes(" ")),
    labelSelector: programEvidenceLocator,
    dateSelector: programEvidenceLocator,
    daySeparator: z.enum(["●", "-"]),
    dayCount: z.int().min(2).max(7),
    reviewPolicy: z.literal("additive"),
  }),
  fields: z.strictObject({
    lineup: z.strictObject({ kind: z.literal("html"), selector: programEvidenceLocator }),
  }),
});
const cardPair = z.strictObject({
  binding: recipeBinding.refine(
    ({ documentPaths, ...binding }) =>
      documentPaths.length === 1 &&
      !binding.programCpuMs &&
      !binding.entryFetchPath &&
      !binding.entryMaxBytes &&
      !binding.linkedHtml &&
      !binding.ticketSupplement &&
      !binding.pageSequence,
  ),
  recipe: z.strictObject({
    version: z.literal(1),
    recipeId: id,
    revision: recipeRevision,
    steps: z.tuple([cardStep]),
  }),
});
export type ProgramCardPair = z.infer<typeof cardPair>;
type CardStep = z.infer<typeof cardStep>;
type HtmlSelection = ReturnType<CheerioAPI>;

/** Read the approved card locators that a card authority names by revision and digest. */
export function readProgramCardPair(binding: unknown, recipe: unknown, pairSha256: string) {
  const pair = cardPair.safeParse({ binding, recipe });
  return pair.success && sha256Text(JSON.stringify(pair.data)) === pairSha256 ? pair.data : null;
}

const hiddenStyle =
  /display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:[;\s!]|$)/i;
const transparentStyle =
  /(?:^|;)\s*opacity\s*:\s*(?:0(?:\.0*)?|\.0+)%?\s*(?:!\s*important\s*)?(?:;|$)/i;
const visibleBranches = new WeakMap<AnyNode, boolean>();

function inVisibleText(html: CheerioAPI, selected: HtmlSelection) {
  return everyBranch(selected, visibleBranches, (part) => {
    const element = html(part);
    const style = element.attr("style") ?? "";
    return (
      !element.is("[hidden],[inert],script,style,template,noscript,footer,nav") &&
      element.attr("aria-hidden")?.trim().toLowerCase() !== "true" &&
      !hiddenStyle.test(style) &&
      !transparentStyle.test(style)
    );
  });
}

function visibleText(html: CheerioAPI, selected: HtmlSelection) {
  if (!inVisibleText(html, selected) || !inVisibleText(html, selected.find("*")))
    throw new RecipeReplayError("Hidden or non-content field evidence");
  const text = selected.text();
  const normalized = normalizeRecipeText(text);
  if (!text.isWellFormed() || !normalized || normalized.length > 200 || /\p{Cc}/u.test(normalized))
    throw new RecipeReplayError("Invalid field evidence");
  return normalized;
}

function exactCanonical(html: CheerioAPI, url: string) {
  const canonical = html('link[rel~="canonical" i]');
  return canonical.length === 1 && canonical.parent().is("head") && canonical.attr("href") === url;
}

function consecutiveDateInterval(
  year: number,
  monthName: string,
  days: number[],
  dayCount: number,
) {
  const month = englishMonths.indexOf(monthName.toLowerCase()) + 1;
  if (!month || days.length !== dayCount) return undefined;
  const iso = (day: number) =>
    `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  if (days.some((day, index) => day !== days[0] + index || !isCalendarDate(iso(day))))
    return undefined;
  return { startDate: iso(days[0]), endDate: iso(days.at(-1)!) };
}

function affixedYear(marker: string, { before, after }: z.infer<typeof yearAffixes>) {
  return marker.startsWith(before) && marker.endsWith(after)
    ? marker.slice(before.length, marker.length - after.length)
    : "";
}

function verifyEdition(html: CheerioAPI, step: CardStep, url: string, year: number) {
  const main = html("main");
  const section = html(step.section);
  const titles = html("title");
  const heading = htmlChildren(section, step.edition.selector);
  const { before, after } = step.edition.yearAffixes;
  const headingAffixes = { before: before.toLowerCase(), after: after.toLowerCase() };
  const mainHeadings = main.find("h1,h2,h3,h4,h5,h6");
  if (!nestsWithinLimit(mainHeadings) || !nestsWithinLimit(heading))
    throw new RecipeReplayError("Ambiguous lineup headings");
  // The unscoped read can only reject competing edition headings.
  const editionHeadings = mainHeadings.filter((_, node) =>
    /^[1-9][0-9]{3}$/.test(
      affixedYear(normalizeRecipeText(html(node).text()).toLowerCase(), headingAffixes),
    ),
  );
  if (
    main.length !== 1 ||
    section.length !== 1 ||
    heading.length !== 1 ||
    section.closest("main").get(0) !== main.get(0) ||
    !exactCanonical(html, url) ||
    html("base[href]").length ||
    titles.length !== 1 ||
    !titles.parent().is("head") ||
    affixedYear(visibleText(html, titles), step.lineupCardInterval.titleAffixes) !== String(year) ||
    affixedYear(visibleText(html, heading), step.edition.yearAffixes) !== String(year) ||
    editionHeadings.length !== 1 ||
    editionHeadings.get(0) !== heading.get(0)
  )
    throw new RecipeReplayError("Unproven lineup edition or document identity");
}

function readDatedLineupCards(html: CheerioAPI, step: CardStep, year: number) {
  const rule = step.lineupCardInterval;
  const section = html(step.section);
  const group = htmlChildren(section, rule.groupSelector);
  const slots = htmlChildren(group, step.fields.lineup.selector);
  if (group.length !== 1 || !slots.length || slots.length > MAX_FIELD_VALUES)
    throw new RecipeReplayError("Missing or ambiguous lineup card group");
  const cards = slots.toArray().map((slot) => html(slot).children(rule.cardSelector));
  const cardTag = cards[0].prop("tagName");
  // Off-path markers are only contradiction checks, not sources of new cards.
  const mainCards = section.closest("main").find(rule.cardSelector);
  if (
    cards.some((card) => card.length !== 1 || card.prop("tagName") !== cardTag) ||
    section.find(rule.cardSelector).length !== cards.length ||
    mainCards.filter((_, card) => html(card).prop("tagName") === cardTag).length !== cards.length
  )
    throw new RecipeReplayError("Missing or misplaced lineup card");
  const readCardText = (card: HtmlSelection, path: string) => {
    const selected = htmlChildren(card, path);
    if (selected.length !== 1 || card.find(path.split(" > ").at(-1)!).length !== 1)
      throw new RecipeReplayError("Missing or ambiguous lineup card field");
    return visibleText(html, selected);
  };
  const labels = new Set<string>();
  const observed = cards.map((card) => {
    const value = readCardText(card, rule.labelSelector);
    const key = value.toLowerCase();
    if (labels.has(key)) throw new RecipeReplayError("Repeated lineup card label");
    labels.add(key);
    const date = readCardText(card, rule.dateSelector);
    const parts = /^([0-9]{1,2}(?:\s*[-●]\s*[0-9]{1,2}){1,6}) ([A-Za-z]+)$/.exec(date);
    const days = parts?.[1].split(rule.daySeparator).map((day) => day.trim());
    const interval =
      parts && days?.every((day) => /^[0-9]{1,2}$/.test(day))
        ? consecutiveDateInterval(year, parts[2], days.map(Number), rule.dayCount)
        : undefined;
    if (!interval) throw new RecipeReplayError("Invalid lineup card dates");
    return { value, interval };
  });
  const { startDate, endDate } = observed[0].interval;
  if (
    observed.some(
      ({ interval }) => interval.startDate !== startDate || interval.endDate !== endDate,
    )
  )
    throw new RecipeReplayError("Conflicting lineup card intervals");
  return {
    value: observed.map(({ value }) => value),
    interval: { startDate, endDate, cardCount: cards.length, selector: rule.dateSelector },
  };
}

function requireSameOrMissingNodes(previous: HtmlSelection, current: HtmlSelection) {
  if (
    previous.length > 0 &&
    (previous.length !== current.length ||
      previous.toArray().some((node, index) => node !== current.get(index)))
  )
    throw new RecipeReplayError("Competing lineup card witnesses");
}

/** Proposed locators may replace approved ones only where the approved ones no longer match elsewhere. */
function verifyLocatorContinuity(html: CheerioAPI, approved: CardStep, step: CardStep) {
  const prior = approved.lineupCardInterval;
  const proposed = step.lineupCardInterval;
  const section = html(step.section);
  requireSameOrMissingNodes(html(approved.section), section);
  requireSameOrMissingNodes(
    htmlChildren(section, approved.edition.selector),
    htmlChildren(section, step.edition.selector),
  );
  const group = htmlChildren(section, proposed.groupSelector);
  requireSameOrMissingNodes(htmlChildren(section, prior.groupSelector), group);
  requireSameOrMissingNodes(
    htmlChildren(group, approved.fields.lineup.selector),
    htmlChildren(group, step.fields.lineup.selector),
  );
  const cards = section.find(proposed.cardSelector);
  if (cards.length > MAX_FIELD_VALUES)
    throw new RecipeReplayError("Too many lineup card witnesses");
  for (const card of cards.toArray()) {
    const node = html(card);
    for (const field of ["labelSelector", "dateSelector"] as const) {
      if (prior[field] === proposed[field]) continue;
      // An old label or date still competes even if its original ancestor path moved.
      requireSameOrMissingNodes(
        node.find(prior[field].split(" > ").at(-1)!),
        htmlChildren(node, proposed[field]),
      );
    }
  }
}

export const cardLocatorOverrides = z
  .strictObject({
    section: programEvidenceLocator.optional(),
    editionSelector: programEvidenceLocator.optional(),
    groupSelector: programEvidenceLocator.optional(),
    slotSelector: programEvidenceLocator.optional(),
    labelSelector: programEvidenceLocator.optional(),
    dateSelector: programEvidenceLocator.optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

function overrideLocators(
  approved: CardStep,
  supplied: z.infer<typeof cardLocatorOverrides>,
): CardStep {
  const { edition, lineupCardInterval, fields } = approved;
  return {
    ...approved,
    section: supplied.section ?? approved.section,
    edition: { ...edition, selector: supplied.editionSelector ?? edition.selector },
    fields: {
      lineup: { ...fields.lineup, selector: supplied.slotSelector ?? fields.lineup.selector },
    },
    lineupCardInterval: {
      ...lineupCardInterval,
      groupSelector: supplied.groupSelector ?? lineupCardInterval.groupSelector,
      labelSelector: supplied.labelSelector ?? lineupCardInterval.labelSelector,
      dateSelector: supplied.dateSelector ?? lineupCardInterval.dateSelector,
    },
  };
}

/** Read the dated cards independently of the program, under the approved or explicitly replaced locators. */
export function readProgramCardLineup(
  { binding, recipe }: ProgramCardPair,
  capture: Capture,
  supplied?: z.infer<typeof cardLocatorOverrides>,
): LineupObservation {
  const url = binding.origin + binding.entryPath;
  if (
    capture.url !== url ||
    capture.format !== "html" ||
    !programCaptureInputSchema.safeParse(capture).success
  )
    throw new RecipeReplayError("Invalid captured document");
  const [approved] = recipe.steps;
  const step = supplied ? overrideLocators(approved, supplied) : approved;
  const html = loadPage(capture.body);
  const observedYear = binding.editionYear;
  verifyEdition(html, step, url, observedYear);
  if (supplied) verifyLocatorContinuity(html, approved, step);
  const { value, interval } = readDatedLineupCards(html, step, observedYear);
  const valueReader = step.fields.lineup;
  return {
    value,
    evidence: {
      url,
      observedAt: capture.observedAt,
      documentSha256: sha256Text(capture.body),
      stepId: step.id,
    },
    editionProof: {
      scope: "htmlSection",
      sectionSelector: step.section,
      observedYear,
      editionReader: step.edition,
      valueReader,
    },
    sectionProof: {
      sectionSelector: step.section,
      editionSelector: step.edition.selector,
      fieldSelector: valueReader.selector,
      observedYear,
    },
    items: value.map((value, matchIndex) => ({ value, matchIndex })),
    interval,
  };
}
