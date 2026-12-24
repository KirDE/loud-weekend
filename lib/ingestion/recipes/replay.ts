import type { CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import {
  admissionEnabled,
  admissionVisible,
  htmlChildren,
  readNamedDateRange,
  readPricedProducts,
} from "./admission-evidence.ts";
import { archiveWatchProof, readArchiveWatch, type ArchiveWatchProof } from "./archive-watch.ts";
import { captureInputFor, programCaptureInputFor, sha256Text } from "./capture.ts";
import type { Capture } from "./capture.ts";
import { readClosedDateRange } from "./closed-date-range.ts";
import { readGroupedLineup } from "./grouped-lineup-evidence.ts";
import { readLinkedLineup } from "./linked-lineup-evidence.ts";
import { everyBranch, loadPage, nestsWithinLimit, removeBranches } from "./page-branches.ts";
import { readScopedLineupLinks, readVisibleLineupText } from "./scoped-lineup-links.ts";
import {
  MAX_FIELD_VALUES,
  recipeEntryFetchUrl,
  recipeStepByteLimit,
  recipeStepPath,
  validateRecipePair,
} from "./schema.ts";
import type { RecipeBinding, RecipeStep } from "./schema.ts";

type Document = {
  capture: Capture;
  html?: CheerioAPI;
  json?: unknown;
  hash: string;
};

type Evidence = { url: string; observedAt: string; documentSha256: string; stepId: string };
type SectionProof = {
  sectionSelector: string;
  editionSelector: string;
  fieldSelector: string;
  observedYear: number;
};
type Reader = RecipeStep["edition"];
type HtmlReader = Extract<Reader, { kind: "html" }>;
type HtmlSelection = ReturnType<CheerioAPI>;
type EditionProof = { observedYear: number } & (
  | { scope: "document"; editionReader: Reader; valueReader: Reader }
  | {
      scope: "htmlSection";
      sectionSelector: string;
      editionReader: HtmlReader;
      valueReader: HtmlReader;
    }
);
type Observation<T> = {
  value: T;
  evidence: Evidence;
  editionProof: EditionProof;
  sectionProof?: SectionProof;
};

type FormatFailure = { format: Capture["format"]; evidence: Evidence };
type EditionLocator =
  | { scope: "document"; reader: Reader }
  | { scope: "htmlSection"; sectionSelector: string; reader: HtmlReader };
type DateRange = NonNullable<ReturnType<typeof readNamedDateRange>>;
type EditionFailure = {
  locator: EditionLocator;
  expectedYear: number;
  evidence: Evidence;
} & (
  | { kind: "unproven" }
  | { kind: "yearMismatch"; observedYear: number }
  | { kind: "intervalMismatch"; entryRange: DateRange; observedRange: DateRange }
);
type FieldFailure = {
  field: keyof RecipeStep["fields"];
  reader: Reader;
  evidence: Evidence;
  edition: { observedYear: number } & EditionLocator;
};
type LinkLocator = {
  parentStepId: string;
  parentDocumentSha256: string;
  linkSelector: string;
  targetUrl: string;
};
type DiscoveryProof = LinkLocator & { linkForm: "absolute" | "rootRelative" };
const linkFailureMessages = {
  missingMatch: "Missing or ambiguous document link",
  ambiguousMatch: "Missing or ambiguous document link",
  notAnchor: "Missing or ambiguous document link",
  differentTarget: "Document link differs from authorized destination",
  explicitBase: "Relative links with an explicit document base are unsupported",
  inactive: "Inactive document link",
} as const;
type LinkFailure = LinkLocator & { kind: keyof typeof linkFailureMessages };
type LinkScope = { section: string; hiddenClasses?: string[] };
type StepContext = { stepId: string; required: boolean; discovery?: DiscoveryProof };
type PricedAdmission = NonNullable<ReturnType<typeof readPricedProducts>>;
type StepOutcome = StepContext &
  (
    | {
        outcome: "collected";
        evidence: Evidence;
        dateRange?: DateRange;
        pricedAdmission?: PricedAdmission;
      }
    | { outcome: "failed"; reason: "captureUnavailable" }
    | { outcome: "failed"; reason: "linkEvidence"; linkFailure: LinkFailure }
    | { outcome: "failed"; reason: "documentFormat"; formatFailure: FormatFailure }
    | { outcome: "failed"; reason: "editionEvidence"; editionFailure: EditionFailure }
    | { outcome: "failed"; reason: "fieldEvidence"; fieldFailure: FieldFailure }
    | { outcome: "notApplicable"; reason: "approvedAdmissionLinkMissing"; linkFailure: LinkFailure }
    | { outcome: "notAttempted"; reason: "dependencyUnavailable" }
  );
type LineupObservation = Observation<string[]> & {
  items: { value: string; matchIndex: number }[];
  interval?: { startDate: string; endDate: string; cardCount: number; selector: string };
  linkedAnnouncement?: NonNullable<ReturnType<typeof readLinkedLineup>>;
  scopedLinks?: Omit<NonNullable<ReturnType<typeof readScopedLineupLinks>>, "interval">;
  groupedLineup?: {
    days: string[];
    items: NonNullable<ReturnType<typeof readGroupedLineup>>["lineup"];
  };
};
type OrganizerInterval = NonNullable<RecipeStep["organizerInterval"]>;
type OrganizerObservation = Observation<string> & {
  interval?: { startDate: string; endDate: string; selector: string };
};
// Approved evidence can use the original clause without adding it to replay previews or manifests.
const organizerDefinitionExcerpts = new WeakMap<OrganizerObservation, string>();

export function readOrganizerDefinitionExcerpt(observation: OrganizerObservation) {
  return organizerDefinitionExcerpts.get(observation);
}

type OrdinaryAdmissionObservation = Observation<"available" | "soldOut"> & {
  product: { selector: string; label: string };
  excerpt: string;
  interval?: DateRange;
  pricedAdmission?: PricedAdmission;
};
type Observations = {
  lineup?: LineupObservation;
  headliners?: LineupObservation;
  organizerName?: OrganizerObservation;
  ordinaryAdmission?: OrdinaryAdmissionObservation;
};

export class RecipeReplayError extends Error {}

class EvidenceError extends RecipeReplayError {}

class StepError extends RecipeReplayError {
  readonly reason: "captureUnavailable" | "dependencyUnavailable";

  constructor(reason: StepError["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}

class LinkEvidenceError extends RecipeReplayError {
  readonly linkFailure: LinkFailure;

  constructor(linkFailure: LinkFailure) {
    super(linkFailureMessages[linkFailure.kind]);
    this.linkFailure = linkFailure;
  }
}

class DocumentFormatError extends RecipeReplayError {
  readonly formatFailure: FormatFailure;

  constructor(message: string, formatFailure: FormatFailure) {
    super(message);
    this.formatFailure = formatFailure;
  }
}

class EditionEvidenceError extends RecipeReplayError {
  readonly editionFailure: EditionFailure;

  constructor(message: string, editionFailure: EditionFailure) {
    super(message);
    this.editionFailure = editionFailure;
  }
}

class FieldEvidenceError extends RecipeReplayError {
  readonly fieldFailure: FieldFailure;

  constructor(message: string, fieldFailure: FieldFailure) {
    super(message);
    this.fieldFailure = fieldFailure;
  }
}

function jsonDocument(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    throw new EvidenceError("Invalid captured JSON");
  }
}

function openDocument(capture: Capture, hash: string): Document {
  return capture.format === "html"
    ? { capture, hash, html: loadPage(capture.body) }
    : { capture, hash, json: jsonDocument(capture.body) };
}

function readPath(root: unknown, path: (string | number)[]): unknown {
  for (const key of path) {
    if (
      root === null ||
      typeof root !== "object" ||
      Array.isArray(root) !== (typeof key === "number") ||
      !Object.hasOwn(root, key)
    )
      return undefined;
    root = (root as Record<string | number, unknown>)[key];
  }
  return root;
}

const hidden = (attrs: Record<string, string>) =>
  Object.hasOwn(attrs, "hidden") ||
  Object.hasOwn(attrs, "inert") ||
  attrs["aria-hidden"]?.trim().toLowerCase() === "true" ||
  /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:[;\s!]|$))/i.test(
    attrs.style ?? "",
  );

type TextVisibility = boolean | "organizer";

const organizerHiddenStyle =
  /visibility\s*:\s*collapse|(?:^|;)\s*opacity\s*:\s*(?:0(?:\.0*)?|\.0+)%?\s*(?:!\s*important\s*)?(?:;|$)/i;

function excludedTextNode(html: CheerioAPI, node: AnyNode, organizer: boolean) {
  const element = html(node);
  const attrs = element.attr() ?? {};
  return (
    hidden(attrs) ||
    element.is("script, style, template, noscript") ||
    (organizer && (element.is("footer, nav") || organizerHiddenStyle.test(attrs.style ?? "")))
  );
}

const textBranches = new WeakMap<AnyNode, boolean>();
const organizerTextBranches = new WeakMap<AnyNode, boolean>();

function inVisibleText(html: CheerioAPI, selected: HtmlSelection, organizer = false) {
  const known = organizer ? organizerTextBranches : textBranches;
  return everyBranch(selected, known, (part) => !excludedTextNode(html, part, organizer));
}

function requireVisibleText(html: CheerioAPI, node: AnyNode, organizer = false) {
  const element = html(node);
  if (
    !inVisibleText(html, element, organizer) ||
    !inVisibleText(html, element.find("*"), organizer)
  ) {
    throw new EvidenceError("Hidden or non-content field evidence");
  }
}

function exactCanonical(html: CheerioAPI, url: string) {
  const canonical = html('link[rel~="canonical" i]');
  return canonical.length === 1 && canonical.parent().is("head") && canonical.attr("href") === url;
}

function verifyAssetPins(
  html: CheerioAPI,
  origin: string,
  matches: HtmlSelection,
  pins: NonNullable<HtmlReader["assetPins"]>,
) {
  const allowRelative = !html("base[href]").length;
  const matchesPath = (value: string | undefined, path: string) =>
    value === origin + path || (allowRelative && value === path);
  const expected = new Map(pins.map((pin) => [pin.caption, pin]));
  const seen = new Set<string>();
  for (const node of matches.toArray()) {
    const element = html(node);
    const caption = element.attr("title");
    if (caption === undefined) continue;
    const pin = expected.get(normalizeRecipeText(caption));
    if (!pin) continue;
    const image = element.children("img");
    if (
      seen.has(pin.caption) ||
      caption !== pin.caption ||
      !element.is("a") ||
      image.length !== 1 ||
      hidden(image.attr() ?? {}) ||
      !matchesPath(element.attr("href"), pin.hrefPath) ||
      !matchesPath(image.attr("src"), pin.imagePath)
    ) {
      throw new EvidenceError("Mismatched or ambiguous lineup asset evidence");
    }
    seen.add(pin.caption);
  }
  if (seen.size !== pins.length) throw new EvidenceError("Missing lineup asset evidence");
}

function readCorroboratedCards(html: CheerioAPI, reader: HtmlReader) {
  const proof = reader.cardProof!;
  const container = html(proof.container);
  const cards = htmlChildren(container, reader.selector);
  if (
    container.length !== 1 ||
    html("base[href]").length ||
    cards.length < proof.minCards ||
    cards.length > proof.maxCards
  ) {
    throw new EvidenceError("Missing or ambiguous lineup cards");
  }
  const seen = new Set<string>();
  const targets = new Set<string>();
  return cards.toArray().map((node) => {
    const card = html(node);
    const caption = htmlChildren(card, proof.label);
    const link = htmlChildren(card, proof.link);
    const label = normalizeRecipeText(caption.text());
    const key = label.toLowerCase();
    const href = link.attr("href") ?? "";
    if (
      caption.length !== 1 ||
      link.length !== 1 ||
      !link.is("a") ||
      !inVisibleText(html, caption) ||
      !inVisibleText(html, caption.find("*")) ||
      !inVisibleText(html, link) ||
      !label ||
      label.length > 100 ||
      /\b(?:19|20)[0-9]{2}\b/.test(label) ||
      link.attr("title") !== label ||
      card.attr(proof.labelAttribute)?.toLowerCase() !== key ||
      !href.startsWith(proof.hrefPrefix) ||
      !/^[a-z0-9-]+\/$/.test(href.slice(proof.hrefPrefix.length)) ||
      seen.has(key) ||
      targets.has(href)
    )
      throw new EvidenceError("Uncorroborated or ambiguous lineup card");
    seen.add(key);
    targets.add(href);
    return label;
  });
}

function selectHtmlMatches(html: CheerioAPI, selector: string, section?: string) {
  let matches = html(section ?? selector);
  if (section) {
    if (matches.length !== 1) throw new EvidenceError("Missing or ambiguous edition section");
    matches = htmlChildren(matches, selector);
  }
  if (matches.length > MAX_FIELD_VALUES || !nestsWithinLimit(matches))
    throw new EvidenceError("Too many field matches");
  return matches;
}

function readValues(
  doc: Document,
  reader: Reader,
  section?: string,
  strictText: TextVisibility = false,
): unknown[] {
  if (reader.kind === "html") {
    const html = doc.html;
    if (!html) throw new EvidenceError("Missing HTML");
    if (reader.cardProof) return readCorroboratedCards(html, reader);
    const matches = selectHtmlMatches(html, reader.selector, section);
    if (reader.assetPins)
      verifyAssetPins(html, new URL(doc.capture.url).origin, matches, reader.assetPins);
    const shown = new WeakMap<AnyNode, boolean>();
    return matches.toArray().map((node) => {
      const element = html(node);
      if (strictText) {
        requireVisibleText(html, node, strictText === "organizer");
      } else if (reader.attribute || reader.yearAffixes) {
        if (!everyBranch(element, shown, (part) => !hidden(html(part).attr() ?? {}))) {
          throw new EvidenceError("Hidden field evidence");
        }
      }
      return reader.attribute ? element.attr(reader.attribute) : element.text();
    });
  }
  let root = doc.json;
  if (reader.kind === "jsonLd") {
    const blocks = doc.html?.('script[type="application/ld+json"]');
    if (blocks?.length !== 1) throw new EvidenceError("Missing or ambiguous JSON-LD");
    root = jsonDocument(blocks.text());
  }
  const value = readPath(root, reader.path);
  return Array.isArray(value) ? value : [value];
}

export function normalizeRecipeText(value: string) {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function textValues(
  doc: Document,
  reader: Reader,
  limit: number,
  section?: string,
  strictText: TextVisibility = false,
): string[] {
  const raw = readValues(doc, reader, section, strictText);
  if (!raw.length || raw.length > limit)
    throw new EvidenceError("Missing or ambiguous field evidence");
  return raw.map(evidenceText);
}

function evidenceText(value: unknown) {
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== "string" || !text.isWellFormed()) {
    throw new EvidenceError("Invalid field evidence");
  }
  const normalized = normalizeRecipeText(text);
  if (!normalized || normalized.length > 200 || /\p{Cc}/u.test(normalized)) {
    throw new EvidenceError("Invalid field evidence");
  }
  return normalized;
}

function organizerDefinition(
  doc: Document,
  reader: Reader,
  section: string | undefined,
  definition: OrganizerInterval["nameDefinition"],
) {
  const { prefix, containerAttribute, mainHeading, sectionHeading } = definition;
  const html = doc.html;
  if (!html || reader.kind !== "html") throw new EvidenceError("Missing organizer HTML");
  const label = normalizeRecipeText(prefix);
  const marker = label + " ";
  const foldedLabel = label.toLowerCase();
  const main = html("main");
  if (main.length !== 1 || main.find("h1").length !== 1)
    throw new EvidenceError("Missing or ambiguous organizer terms");
  const title = main.find("h1");
  const paragraphs = main.find("p");
  if (!nestsWithinLimit(paragraphs))
    throw new EvidenceError("Missing or ambiguous organizer definition");
  const clauses = paragraphs.filter((_, node) => {
    const paragraph = html(node);
    if (!inVisibleText(html, paragraph, true)) return false;
    const visible = paragraph.clone();
    removeBranches(visible.find("*").filter((_, part) => excludedTextNode(html, part, true)));
    const text = normalizeRecipeText(visible.text()).toLowerCase();
    const boundary = text[foldedLabel.length];
    return text.startsWith(foldedLabel) && (boundary === undefined || !/\w/u.test(boundary));
  });
  if (clauses.length !== 1) throw new EvidenceError("Missing or ambiguous organizer definition");
  const clauseNode = clauses.get(0)!;
  const clauseText = normalizeRecipeText(clauses.text());
  const heading = clauses.prevAll("h1,h2,h3,h4,h5,h6").first();
  if (
    !selectHtmlMatches(html, reader.selector, section).toArray().includes(clauseNode) ||
    !clauseText.startsWith(marker) ||
    !Object.hasOwn(clauses.parent().attr() ?? {}, containerAttribute) ||
    !heading.is(sectionHeading.tag) ||
    normalizeRecipeText(title.text()) !== normalizeRecipeText(mainHeading) ||
    normalizeRecipeText(heading.text()) !== normalizeRecipeText(sectionHeading.text)
  ) {
    throw new EvidenceError("Organizer definition is outside the contracted heading scope");
  }
  for (const node of [clauseNode, title.get(0)!, heading.get(0)!])
    requireVisibleText(html, node, true);

  const name = readOrganizerDefinitionName(clauseText, definition);
  if (!name) throw new EvidenceError("Invalid organizer definition");
  return { name, excerpt: clauseText };
}

export function readOrganizerDefinitionName(
  clauseText: string,
  { prefix, separator }: Pick<OrganizerInterval["nameDefinition"], "prefix" | "separator">,
) {
  const marker = normalizeRecipeText(prefix) + " ";
  if (!clauseText.startsWith(marker) || normalizeRecipeText(clauseText) !== clauseText) return null;
  const clause = clauseText.slice(marker.length);
  const delimiter = ` ${separator} `;
  const boundary = clause.indexOf(delimiter);
  const name = clause.slice(0, Math.max(boundary, 0));
  const details = clause.slice(boundary + delimiter.length);
  if (
    !/^[\p{L}\p{N}][\p{L}\p{N} &'./()]{1,149}$/u.test(name) ||
    !/^\S.{0,200}$/u.test(details) ||
    !details.isWellFormed() ||
    /\p{Cc}/u.test(details)
  )
    return null;
  return name;
}

function linkForm(
  parent: Document,
  locator: LinkLocator,
  scope?: LinkScope,
  matchCount?: number,
): DiscoveryProof["linkForm"] {
  const { linkSelector, targetUrl } = locator;
  const html = parent.html;
  const matches = html && (scope ? html(scope.section).find(linkSelector) : html(linkSelector));
  if (matchCount !== undefined && html?.("base[href]").length)
    throw new LinkEvidenceError({ ...locator, kind: "explicitBase" });
  if (!html || !matches?.length) throw new LinkEvidenceError({ ...locator, kind: "missingMatch" });
  if (matches.length !== (matchCount ?? 1))
    throw new LinkEvidenceError({ ...locator, kind: "ambiguousMatch" });
  const anchors = matches.toArray().map((node) => html(node));
  if (anchors.some((anchor) => !anchor.is("a[href]")))
    throw new LinkEvidenceError({ ...locator, kind: "notAnchor" });
  if (
    scope &&
    (!admissionVisible(html, matches, scope.hiddenClasses) || !admissionEnabled(html, matches))
  )
    throw new LinkEvidenceError({ ...locator, kind: "inactive" });
  const href = matches.attr("href");
  if (anchors.some((anchor) => anchor.attr("href") !== href))
    throw new LinkEvidenceError({ ...locator, kind: "ambiguousMatch" });
  if (href === targetUrl) return "absolute";
  if (href !== new URL(targetUrl).pathname) {
    throw new LinkEvidenceError({ ...locator, kind: "differentTarget" });
  }
  // Root-relative evidence is only supported when the capture URL is the document base.
  if (html("base[href]").length) throw new LinkEvidenceError({ ...locator, kind: "explicitBase" });
  return "rootRelative";
}

function discoverStep(
  { access }: RecipeStep,
  binding: ReturnType<typeof validateRecipePair>["binding"],
  docs: ReadonlyMap<string, Document>,
  scope?: LinkScope,
): DiscoveryProof | undefined {
  if (access.kind === "entry") return undefined;
  const parent = docs.get(access.from);
  if (!parent) throw new StepError("dependencyUnavailable", "Missing discovery document");
  if (access.kind === "declared") return undefined;
  const locator = {
    parentStepId: access.from,
    parentDocumentSha256: parent.hash,
    linkSelector: access.selector,
    targetUrl: binding.origin + access.targetPath,
  };
  return { ...locator, linkForm: linkForm(parent, locator, scope, access.matchCount) };
}

const englishMonths = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function consecutiveDateInterval(year: string, monthName: string, span: string, dayCount: number) {
  const month = englishMonths.indexOf(monthName.toLowerCase()) + 1;
  const days = span.split("-").map(Number);
  if (!month || days.length !== dayCount) return undefined;
  const monthText = String(month).padStart(2, "0");
  if (
    days.some(
      (day, index) =>
        day !== days[0] + index ||
        !isCalendarDate(`${year}-${monthText}-${String(day).padStart(2, "0")}`),
    )
  )
    return undefined;
  const iso = (day: number) => `${year}-${monthText}-${String(day).padStart(2, "0")}`;
  return { startDate: iso(days[0]), endDate: iso(days.at(-1)!) };
}

function datedTitleYear(marker: string, rule: NonNullable<HtmlReader["datedTitle"]>) {
  if (!marker.startsWith(rule.before)) return "";
  const parts = /^([1-9][0-9]{3}) - ([A-Za-z]+) ([0-9]{1,2}(?:-[0-9]{1,2}){1,6})$/.exec(
    marker.slice(rule.before.length),
  );
  if (!parts) return "";
  const [, year, monthName, span] = parts;
  return consecutiveDateInterval(year, monthName, span, rule.dayCount) ? year : "";
}

function affixedYear(marker: string, { before, after }: NonNullable<HtmlReader["yearAffixes"]>) {
  return marker.startsWith(before) && marker.endsWith(after)
    ? marker.slice(before.length, marker.length - after.length)
    : "";
}

function verifyLineupCardDocument(step: RecipeStep, doc: Document, year: number) {
  const { html } = doc;
  const config = step.lineupCardInterval!;
  if (!html || !step.section || step.edition.kind !== "html" || !step.edition.yearAffixes) {
    throw new EvidenceError("Missing lineup HTML scope");
  }
  const main = html("main");
  if (main.length !== 1) throw new EvidenceError("Unproven lineup edition or document identity");
  const section = html(step.section);
  const titles = html("title");
  const heading = selectHtmlMatches(html, step.edition.selector, step.section);
  const headingAffixes = {
    before: step.edition.yearAffixes.before.toLowerCase(),
    after: step.edition.yearAffixes.after.toLowerCase(),
  };
  const mainHeadings = main.find("h1,h2,h3,h4,h5,h6");
  if (!nestsWithinLimit(mainHeadings)) throw new EvidenceError("Ambiguous lineup headings");
  // The unscoped read can only reject competing edition headings.
  const editionHeadings = mainHeadings.filter((_, node) =>
    /^[1-9][0-9]{3}$/.test(
      affixedYear(normalizeRecipeText(html(node).text()).toLowerCase(), headingAffixes),
    ),
  );
  if (
    section.closest("main").get(0) !== main.get(0) ||
    !exactCanonical(html, doc.capture.url) ||
    html("base[href]").length ||
    titles.length !== 1 ||
    !titles.parent().is("head") ||
    affixedYear(evidenceText(titles.text()), config.titleAffixes) !== String(year) ||
    editionHeadings.length !== 1 ||
    editionHeadings.get(0) !== heading.get(0)
  ) {
    throw new EvidenceError("Unproven lineup edition or document identity");
  }
  requireVisibleText(html, titles.get(0)!, true);
  requireVisibleText(html, heading.get(0)!, true);
}

function readDatedLineupCards(
  html: CheerioAPI,
  section: HtmlSelection,
  slotSelector: string,
  rule: NonNullable<RecipeStep["lineupCardInterval"]>,
  year: number,
) {
  const group = htmlChildren(section, rule.groupSelector);
  const slots = htmlChildren(group, slotSelector);
  if (group.length !== 1 || !slots.length || slots.length > MAX_FIELD_VALUES) {
    throw new EvidenceError("Missing or ambiguous lineup card group");
  }
  const cards = slots.toArray().map((slot) => html(slot).children(rule.cardSelector));
  const cardTag = cards[0].prop("tagName");
  // Off-path markers are only contradiction checks, not sources of new cards.
  const mainCards = section.closest("main").find(rule.cardSelector);
  if (
    cards.some((card) => card.length !== 1 || card.prop("tagName") !== cardTag) ||
    section.find(rule.cardSelector).length !== cards.length ||
    mainCards.filter((_, card) => html(card).prop("tagName") === cardTag).length !== cards.length
  ) {
    throw new EvidenceError("Missing or misplaced lineup card");
  }
  const readCardText = (card: HtmlSelection, path: string) => {
    const selected = htmlChildren(card, path);
    if (selected.length !== 1 || card.find(path.split(" > ").at(-1)!).length !== 1) {
      throw new EvidenceError("Missing or ambiguous lineup card field");
    }
    requireVisibleText(html, selected.get(0)!, true);
    return evidenceText(selected.text());
  };
  const labels = new Set<string>();
  const observed = cards.map((card) => {
    const value = readCardText(card, rule.labelSelector);
    const key = value.toLowerCase();
    if (labels.has(key)) throw new EvidenceError("Repeated lineup card label");
    labels.add(key);
    const date = readCardText(card, rule.dateSelector);
    const parts = /^([0-9]{1,2}(?:\s*[-●]\s*[0-9]{1,2}){1,6}) ([A-Za-z]+)$/.exec(date);
    const days = parts?.[1].split(rule.daySeparator).map((day) => day.trim());
    const interval =
      parts && days?.every((day) => /^[0-9]{1,2}$/.test(day))
        ? consecutiveDateInterval(String(year), parts[2], days.join("-"), rule.dayCount)
        : undefined;
    if (!interval) throw new EvidenceError("Invalid lineup card dates");
    return { value, interval };
  });
  const { startDate, endDate } = observed[0].interval;
  if (
    observed.some(
      ({ interval }) => interval.startDate !== startDate || interval.endDate !== endDate,
    )
  ) {
    throw new EvidenceError("Conflicting lineup card intervals");
  }
  return {
    values: observed.map(({ value }) => value),
    interval: { startDate, endDate, cardCount: cards.length, selector: rule.dateSelector },
  };
}

function requireSameOrMissingCardNodes(previous: HtmlSelection, current: HtmlSelection) {
  if (
    previous.length > 0 &&
    (previous.length !== current.length ||
      previous.toArray().some((node, index) => node !== current.get(index)))
  ) {
    throw new EvidenceError("Competing lineup card witnesses");
  }
}

function verifyCardLocatorContinuity(html: CheerioAPI, approved: RecipeStep, step: RecipeStep) {
  const prior = approved.lineupCardInterval;
  const proposed = step.lineupCardInterval;
  const priorSlots = approved.fields.lineup;
  const proposedSlots = step.fields.lineup;
  if (
    !prior ||
    !proposed ||
    !approved.section ||
    !step.section ||
    approved.edition.kind !== "html" ||
    step.edition.kind !== "html" ||
    priorSlots?.kind !== "html" ||
    proposedSlots?.kind !== "html"
  )
    throw new EvidenceError("Missing original lineup card scope");
  const section = html(step.section);
  requireSameOrMissingCardNodes(html(approved.section), section);
  requireSameOrMissingCardNodes(
    htmlChildren(section, approved.edition.selector),
    htmlChildren(section, step.edition.selector),
  );
  const group = htmlChildren(section, proposed.groupSelector);
  requireSameOrMissingCardNodes(htmlChildren(section, prior.groupSelector), group);
  requireSameOrMissingCardNodes(
    htmlChildren(group, priorSlots.selector),
    htmlChildren(group, proposedSlots.selector),
  );
  const cards = section.find(proposed.cardSelector);
  if (cards.length > MAX_FIELD_VALUES) throw new EvidenceError("Too many lineup card witnesses");
  for (const card of cards.toArray()) {
    const node = html(card);
    for (const field of ["labelSelector", "dateSelector"] as const) {
      if (prior[field] === proposed[field]) continue;
      // An old label or date still competes even if its original ancestor path moved.
      requireSameOrMissingCardNodes(
        node.find(prior[field].split(" > ").at(-1)!),
        htmlChildren(node, proposed[field]),
      );
    }
  }
}

function verifyEdition(
  step: RecipeStep,
  doc: Document,
  evidence: Evidence,
  expectedYear: number,
  locator: EditionLocator,
  linked?: { entryRange?: DateRange; hiddenClasses?: string[] },
) {
  const context = { locator, evidence, expectedYear };
  if (step.groupedLineup && step.edition.kind === "html") {
    const { html } = doc;
    const title = html && readVisibleLineupText(html, html(step.edition.selector));
    const dateRange =
      html &&
      title &&
      html("title").length === 1 &&
      exactCanonical(html, evidence.url) &&
      !html("base[href]").length &&
      readClosedDateRange(title, step.groupedLineup.date);
    if (!dateRange)
      throw new EditionEvidenceError("Unproven grouped lineup edition interval", {
        ...context,
        kind: "unproven",
      });
    if (dateRange.year !== expectedYear)
      throw new EditionEvidenceError("Wrong edition evidence", {
        ...context,
        kind: "yearMismatch",
        observedYear: dateRange.year,
      });
    return { observedYear: dateRange.year, dateRange };
  }
  if (step.edition.kind === "html" && step.edition.dateRange && doc.html) {
    const html = doc.html;
    let dateRange: DateRange | undefined;
    try {
      const markers = selectHtmlMatches(html, step.edition.selector, step.section);
      dateRange = readNamedDateRange(
        markers
          .toArray()
          .filter((node) => admissionVisible(html, html(node), linked?.hiddenClasses))
          .map((node) => {
            requireVisibleText(html, node);
            return evidenceText(html(node).text());
          }),
      );
    } catch (error) {
      if (!(error instanceof EvidenceError)) throw error;
      throw new EditionEvidenceError(error.message, { ...context, kind: "unproven" });
    }
    if (!dateRange)
      throw new EditionEvidenceError("Invalid or conflicting visible date ranges", {
        ...context,
        kind: "unproven",
      });
    if (dateRange.year !== expectedYear)
      throw new EditionEvidenceError("Wrong edition evidence", {
        ...context,
        kind: "yearMismatch",
        observedYear: dateRange.year,
      });
    const entryRange = linked?.entryRange;
    if (
      entryRange &&
      (entryRange.startDate !== dateRange.startDate || entryRange.endDate !== dateRange.endDate)
    ) {
      throw new EditionEvidenceError("Linked admission interval differs from entry evidence", {
        ...context,
        kind: "intervalMismatch",
        entryRange,
        observedRange: dateRange,
      });
    }
    return { observedYear: dateRange.year, dateRange };
  }
  let marker: string;
  try {
    if (step.lineupLinkInterval) {
      const { html } = doc;
      if (!html || !step.section || step.edition.kind !== "html") {
        throw new EvidenceError("Missing linked lineup section");
      }
      const section = html(step.section);
      const heading =
        section.length === 1 && readVisibleLineupText(html, section.find(step.edition.selector));
      if (!heading || html("base[href]").length || !exactCanonical(html, doc.capture.url)) {
        throw new EvidenceError("Unproven linked lineup edition or document identity");
      }
      marker = heading;
    } else {
      [marker] = textValues(
        doc,
        step.edition,
        1,
        step.section,
        step.organizerInterval
          ? "organizer"
          : Boolean(
              step.fields.ordinaryAdmission ||
              step.fields.headliners ||
              step.linkedLineup ||
              (step.edition.kind === "html" && step.edition.datedTitle),
            ),
      );
    }
  } catch (error) {
    if (!(error instanceof EvidenceError)) throw error;
    throw new EditionEvidenceError(error.message, { ...context, kind: "unproven" });
  }
  const affixes = step.edition.kind === "html" ? step.edition.yearAffixes : undefined;
  const datedTitle = step.edition.kind === "html" ? step.edition.datedTitle : undefined;
  const year = datedTitle
    ? datedTitleYear(marker, datedTitle)
    : affixes
      ? affixedYear(marker, affixes)
      : marker;
  if (!/^[1-9][0-9]{3}$/.test(year)) {
    throw new EditionEvidenceError("Invalid edition evidence", { ...context, kind: "unproven" });
  }
  const observedYear = Number(year);
  if (observedYear !== expectedYear) {
    throw new EditionEvidenceError("Wrong edition evidence", {
      ...context,
      kind: "yearMismatch",
      observedYear,
    });
  }
  if (step.lineupCardInterval) {
    try {
      verifyLineupCardDocument(step, doc, observedYear);
    } catch (error) {
      if (!(error instanceof EvidenceError)) throw error;
      throw new EditionEvidenceError(error.message, { ...context, kind: "unproven" });
    }
  }
  return { observedYear };
}

function collectStep(
  step: RecipeStep,
  expectedYear: number,
  url: string,
  capture: Capture | undefined,
  linked?: { entryRange?: DateRange; hiddenClasses?: string[] },
  approvedCardWitness?: RecipeStep,
) {
  if (!capture || capture.format !== step.format)
    throw new StepError("captureUnavailable", "Missing authorized captured document");

  const evidence = {
    url,
    observedAt: capture.observedAt,
    documentSha256: sha256Text(capture.body),
    stepId: step.id,
  };
  let doc: Document;
  try {
    doc = openDocument(capture, evidence.documentSha256);
  } catch (error) {
    if (!(error instanceof EvidenceError)) throw error;
    throw new DocumentFormatError(error.message, { format: capture.format, evidence });
  }
  const observations: Observations = {};
  if (step.archiveWatch && doc.html && step.section && step.edition.kind === "html") {
    return {
      doc,
      evidence,
      observations,
      archiveWatch: readArchiveWatch(
        doc.html,
        capture.body,
        step.section,
        step.edition.selector,
        step.archiveWatch,
        expectedYear,
        { url, exactCanonical: exactCanonical(doc.html, url) },
      ),
    };
  }
  const locator: EditionLocator =
    !step.groupedLineup && step.section && step.edition.kind === "html"
      ? { scope: "htmlSection", sectionSelector: step.section, reader: step.edition }
      : { scope: "document", reader: step.edition };
  const { observedYear, dateRange } = verifyEdition(
    step,
    doc,
    evidence,
    expectedYear,
    locator,
    linked,
  );
  function observe<T>(value: T, reader: Reader): Observation<T> {
    if (!step.section || step.edition.kind !== "html" || reader.kind !== "html") {
      return {
        value,
        evidence,
        editionProof: {
          scope: "document",
          observedYear,
          editionReader: step.edition,
          valueReader: reader,
        },
      };
    }
    return {
      value,
      evidence,
      editionProof: {
        scope: "htmlSection",
        sectionSelector: step.section,
        observedYear,
        editionReader: step.edition,
        valueReader: reader,
      },
      sectionProof: {
        sectionSelector: step.section,
        editionSelector: step.edition.selector,
        fieldSelector: reader.selector,
        observedYear,
      },
    };
  }
  function readField<T>(field: FieldFailure["field"], reader: Reader, read: () => T) {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof EvidenceError)) throw error;
      const edition = { ...locator, observedYear };
      throw new FieldEvidenceError(error.message, { field, reader, evidence, edition });
    }
  }
  function collectField(
    field: FieldFailure["field"],
    reader: Reader,
    limit: number,
    strictText: TextVisibility = false,
  ) {
    return readField(field, reader, () => textValues(doc, reader, limit, step.section, strictText));
  }
  const { groupedLineup, section, edition } = step;
  if (groupedLineup && edition.kind === "html") {
    const reader = { kind: "html" as const, selector: groupedLineup.anchorSelector };
    const grouped = readField("lineup", reader, () => {
      const proof =
        doc.html &&
        dateRange &&
        section &&
        readGroupedLineup(doc.html, section, url, dateRange, groupedLineup);
      if (!proof || !dateRange) throw new EvidenceError("Unproven grouped lineup billing");
      return { proof, dates: dateRange };
    });
    for (const field of ["headliners", "lineup"] as const) {
      const items = grouped.proof[field];
      observations[field] = {
        ...observe(
          items.map(({ value }) => value),
          reader,
        ),
        items: items.map(({ value }, matchIndex) => ({ value, matchIndex })),
        interval: {
          startDate: grouped.dates.startDate,
          endDate: grouped.dates.endDate,
          cardCount: items.length,
          selector: edition.selector,
        },
        groupedLineup: { days: grouped.proof.days, items },
      };
    }
    return { doc, evidence, observations, dateRange };
  }
  for (const field of ["lineup", "headliners"] as const) {
    const reader = step.fields[field];
    if (!reader) continue;
    const dated =
      field === "lineup" && step.lineupCardInterval
        ? readField(field, reader, () => {
            if (!doc.html || !step.section || reader.kind !== "html")
              throw new EvidenceError("Missing lineup HTML scope");
            if (approvedCardWitness)
              verifyCardLocatorContinuity(doc.html, approvedCardWitness, step);
            return readDatedLineupCards(
              doc.html,
              doc.html(step.section),
              reader.selector,
              step.lineupCardInterval!,
              observedYear,
            );
          })
        : null;
    const linkedRule = field === "lineup" ? step.linkedLineup : undefined;
    const linked = linkedRule
      ? readField(field, reader, () => {
          const announcement =
            doc.html && readLinkedLineup(doc.html, url, observedYear, linkedRule);
          if (!announcement) throw new EvidenceError("Unproven linked artist announcement");
          return announcement;
        })
      : undefined;
    const scopedRule = field === "lineup" ? step.lineupLinkInterval : undefined;
    const scoped = scopedRule
      ? readField(field, reader, () => {
          const proof =
            doc.html &&
            step.section &&
            readScopedLineupLinks(doc.html, step.section, url, observedYear, scopedRule);
          if (!proof) throw new EvidenceError("Unproven scoped additive lineup links");
          return proof;
        })
      : undefined;
    const values =
      dated?.values ??
      scoped?.items.map(({ value }) => value) ??
      linked?.items.map(({ value }) => value) ??
      collectField(field, reader, MAX_FIELD_VALUES, field === "headliners");
    observations[field] = {
      ...observe([...new Set(values)], reader),
      items: values.map((value, matchIndex) => ({ value, matchIndex })),
      ...(dated && { interval: dated.interval }),
      ...(linked && { linkedAnnouncement: linked }),
      ...(scoped && {
        interval: scoped.interval,
        scopedLinks: {
          scope: scoped.scope,
          continuation: scoped.continuation,
          items: scoped.items,
        },
      }),
    };
  }
  const organizerReader = step.fields.organizerName;
  if (organizerReader) {
    const config = step.organizerInterval;
    if (config) {
      const { name, excerpt } = readField("organizerName", organizerReader, () =>
        organizerDefinition(doc, organizerReader, step.section, config.nameDefinition),
      );
      const reader = { kind: "html", selector: config.selector } as const;
      const [text] = collectField("organizerName", reader, 1, "organizer");
      const parts = /^([0-9]{1,2}(?:-[0-9]{1,2}){1,6}) ([A-Za-z]+) ([1-9][0-9]{3})$/.exec(text);
      const interval =
        parts && Number(parts[3]) === observedYear
          ? consecutiveDateInterval(parts[3], parts[2], parts[1], config.dayCount)
          : undefined;
      if (!interval || !doc.html || !exactCanonical(doc.html, url))
        throw new FieldEvidenceError("Unproven organizer edition interval or document identity", {
          field: "organizerName",
          reader,
          evidence,
          edition: { ...locator, observedYear },
        });
      const organizer = {
        ...observe(name, organizerReader),
        interval: { ...interval, selector: config.selector },
      };
      organizerDefinitionExcerpts.set(organizer, excerpt);
      observations.organizerName = organizer;
    } else {
      const [name] = collectField("organizerName", organizerReader, 1);
      observations.organizerName = observe(name, organizerReader);
    }
  }
  const admission = step.fields.ordinaryAdmission;
  let pricedAdmission: PricedAdmission | undefined;
  if (admission) {
    const reader = { kind: "html", selector: admission.stockSelector } as const;
    if ("kind" in admission) {
      pricedAdmission = readField("ordinaryAdmission", reader, () => {
        if (!doc.html || !step.section || !dateRange)
          throw new EvidenceError("Unproven admission scope");
        const proof = readPricedProducts(
          doc.html,
          doc.html(step.section),
          admission,
          dateRange,
          Boolean(linked),
        );
        if (!proof) throw new EvidenceError("Admission observation exceeds evidence bounds");
        return proof;
      });
      if (pricedAdmission.state !== "unknown") {
        const product = pricedAdmission.products.find(
          ({ state }) => state === pricedAdmission!.state,
        )!;
        observations.ordinaryAdmission = {
          ...observe(pricedAdmission.state, reader),
          product: { selector: admission.productSelector, label: product.label },
          excerpt: `${product.label}; ${pricedAdmission.state}`,
          interval: dateRange,
          pricedAdmission,
        };
      }
    } else
      try {
        const productReader = { kind: "html", selector: admission.productSelector } as const;
        const [label] = textValues(doc, productReader, 1, step.section, true);
        const [excerpt] = textValues(doc, reader, 1, step.section, true);
        const available = normalizeRecipeText(admission.availableText);
        const soldOut = normalizeRecipeText(admission.soldOutText);
        if (
          label !== normalizeRecipeText(admission.productLabel) ||
          new Set([label, available, soldOut]).size !== 3 ||
          (excerpt !== available && excerpt !== soldOut)
        ) {
          throw new EvidenceError("Unproven ordinary-admission stock");
        }
        observations.ordinaryAdmission = {
          ...observe(excerpt === available ? "available" : "soldOut", reader),
          product: { selector: admission.productSelector, label },
          excerpt,
        };
      } catch (error) {
        if (!(error instanceof EvidenceError)) throw error;
        throw new FieldEvidenceError(error.message, {
          field: "ordinaryAdmission",
          reader,
          evidence,
          edition: { ...locator, observedYear },
        });
      }
  }
  return { doc, evidence, observations, dateRange, pricedAdmission };
}

type ProgramEntryWitness =
  | { kind: "cards"; approvedStep?: RecipeStep }
  | { kind: "links" }
  | { kind: "archive"; programBinding: RecipeBinding };

/** Read one program entry with the reviewed declarative reader, without creating a declarative capture. */
export function readProgramEntryWitness(
  bindingInput: unknown,
  recipeInput: unknown,
  captures: readonly Capture[],
  witness: ProgramEntryWitness,
) {
  const pair = validateRecipePair(bindingInput, recipeInput);
  const { binding, recipe } = pair;
  const [step] = recipe.steps;
  const url = binding.origin + binding.entryPath;
  const [capture] = captures;
  const archive = witness.kind === "archive" ? witness.programBinding : undefined;
  const matches =
    (witness.kind === "cards" && step.lineupCardInterval?.reviewPolicy === "additive") ||
    (witness.kind === "links" && step.lineupLinkInterval) ||
    (archive &&
      step.archiveWatch &&
      archive.editionYear === binding.editionYear &&
      archive.origin + archive.entryPath === url &&
      recipeEntryFetchUrl(archive) === recipeEntryFetchUrl(binding));
  if (!matches) throw new RecipeReplayError("Invalid program entry witness");
  if (
    captures.length !== 1 ||
    capture?.url !== url ||
    capture.format !== "html" ||
    !programCaptureInputFor(archive?.entryMaxBytes).safeParse(capture).success
  )
    throw new RecipeReplayError("Invalid captured document");
  const { observations, archiveWatch } = collectStep(
    step,
    binding.editionYear,
    url,
    capture,
    undefined,
    witness.kind === "cards" ? witness.approvedStep : undefined,
  );
  return { pair, observations, archiveWatch: archive && archiveWatchProof.parse(archiveWatch) };
}

function executeReplay(
  bindingInput: unknown,
  recipeInput: unknown,
  captures: readonly Capture[],
  strict: boolean,
  approvedCardWitness?: RecipeStep,
) {
  const { binding, recipe } = validateRecipePair(bindingInput, recipeInput);
  const limits = new Map(
    recipe.steps.map((step) => [
      binding.origin + recipeStepPath(binding, step),
      recipeStepByteLimit(step),
    ]),
  );
  const allowed = new Set(
    strict ? binding.documentPaths.map((path) => binding.origin + path) : limits.keys(),
  );
  if (
    (strict && !recipe.linkedAdmission && captures.length !== recipe.steps.length) ||
    captures.length > recipe.steps.length
  ) {
    throw new RecipeReplayError("Unexpected captured document count");
  }
  const input = new Map<string, Capture>();
  for (const capture of captures) {
    if (
      !captureInputFor(limits.get(capture?.url)).safeParse(capture).success ||
      !allowed.has(capture.url)
    ) {
      throw new RecipeReplayError("Invalid captured document");
    }
    if (input.has(capture.url)) throw new RecipeReplayError("Duplicate captured document");
    input.set(capture.url, capture);
  }
  const docs = new Map<string, Document>();
  const documents: Evidence[] = [];
  const observations: Observations = {};
  const steps: StepOutcome[] = [];
  const [entry, child] = recipe.steps;
  const admission = child?.fields.ordinaryAdmission;
  const linkScope =
    recipe.linkedAdmission && entry.section && admission && "kind" in admission
      ? { section: entry.section, hiddenClasses: admission.hiddenClasses }
      : undefined;
  let entryRange: DateRange | undefined;
  let archiveWatch: ArchiveWatchProof | undefined;
  for (const step of recipe.steps) {
    const context: StepContext = { stepId: step.id, required: step.required !== false };
    try {
      const discovery = discoverStep(step, binding, docs, linkScope);
      if (discovery) context.discovery = discovery;
      const url = binding.origin + recipeStepPath(binding, step);
      const collected = collectStep(
        step,
        binding.editionYear,
        url,
        input.get(url),
        linkScope && { entryRange, hiddenClasses: linkScope.hiddenClasses },
        approvedCardWitness,
      );
      if (linkScope && step === entry) entryRange = collected.dateRange;
      if (collected.archiveWatch) archiveWatch = collected.archiveWatch;
      docs.set(step.id, collected.doc);
      documents.push(collected.evidence);
      Object.assign(observations, collected.observations);
      steps.push({
        ...context,
        outcome: "collected",
        evidence: collected.evidence,
        ...(collected.dateRange && { dateRange: collected.dateRange }),
        ...(collected.pricedAdmission && { pricedAdmission: collected.pricedAdmission }),
      });
    } catch (error) {
      if (
        linkScope &&
        error instanceof LinkEvidenceError &&
        (error.linkFailure.kind === "missingMatch" ||
          (error.linkFailure.kind === "differentTarget" &&
            step.access.kind === "link" &&
            step.access.matchCount === undefined)) &&
        !input.has(error.linkFailure.targetUrl)
      ) {
        steps.push({
          ...context,
          outcome: "notApplicable",
          reason: "approvedAdmissionLinkMissing",
          linkFailure: error.linkFailure,
        });
        continue;
      }
      if (strict) throw error;
      if (error instanceof DocumentFormatError) {
        steps.push({
          ...context,
          outcome: "failed",
          reason: "documentFormat",
          formatFailure: error.formatFailure,
        });
      } else if (error instanceof EditionEvidenceError) {
        steps.push({
          ...context,
          outcome: "failed",
          reason: "editionEvidence",
          editionFailure: error.editionFailure,
        });
      } else if (error instanceof FieldEvidenceError) {
        steps.push({
          ...context,
          outcome: "failed",
          reason: "fieldEvidence",
          fieldFailure: error.fieldFailure,
        });
      } else if (error instanceof LinkEvidenceError) {
        steps.push({
          ...context,
          outcome: "failed",
          reason: "linkEvidence",
          linkFailure: error.linkFailure,
        });
      } else if (!(error instanceof StepError)) {
        throw error;
      } else if (error.reason === "dependencyUnavailable") {
        steps.push({ ...context, outcome: "notAttempted", reason: error.reason });
      } else {
        steps.push({ ...context, outcome: "failed", reason: error.reason });
      }
    }
  }
  return {
    preview: {
      bindingId: binding.bindingId,
      bindingRevision: binding.revision,
      recipeId: recipe.recipeId,
      recipeRevision: recipe.revision,
      editionYear: binding.editionYear,
      ...(binding.lineupPage && { lineupPage: binding.lineupPage }),
      documents,
      observations,
      ...(archiveWatch && { archiveWatch }),
    },
    steps,
  };
}

/** Strict preview for revision comparison and activation. Conditional admission may end after the entry. */
export function replayRecipe(
  bindingInput: unknown,
  recipeInput: unknown,
  captures: readonly Capture[],
  approvedCardWitness?: RecipeStep,
) {
  return executeReplay(bindingInput, recipeInput, captures, true, approvedCardWitness).preview;
}

/** Evidence diagnostics. A complete collection alone grants no permission to publish. */
export function diagnoseRecipeReplay(
  bindingInput: unknown,
  recipeInput: unknown,
  captures: readonly Capture[],
) {
  const { preview, steps } = executeReplay(bindingInput, recipeInput, captures, false);
  const requiredCollectionComplete = steps.every(
    ({ required, outcome }) => !required || outcome === "collected" || outcome === "notApplicable",
  );
  if (!requiredCollectionComplete) {
    const lineupReader = preview.observations.lineup?.editionProof.valueReader;
    if (lineupReader?.kind === "html" && lineupReader.cardProof) delete preview.observations.lineup;
    delete preview.observations.headliners;
    delete preview.observations.ordinaryAdmission;
  }
  return { ...preview, steps, requiredCollectionComplete };
}

/** Diagnose from sealed inputs on both first dispatch and interrupted handoff. */
export function recipeCollectionOutcome(steps: readonly StepOutcome[]) {
  if (steps.every(({ outcome }) => outcome === "collected" || outcome === "notApplicable"))
    return "success";
  // A missing eligible capture is acquisition; an unattempted descendant is not
  // a separate failure. In mixed failures report the earlier pipeline stage.
  return steps.some((step) => step.outcome === "failed" && step.reason === "captureUnavailable")
    ? "fetch_error"
    : "parser_error";
}
