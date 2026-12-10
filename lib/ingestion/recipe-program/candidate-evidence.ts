import { load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import type { FestivalCandidate } from "../types.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionEnabled, admissionVisible, htmlChildren } from "../recipes/admission-evidence.ts";
import { captureInput } from "../recipes/capture.ts";
import { calendarInterval } from "../recipes/closed-date-range.ts";
import { readVisibleLineupText } from "../recipes/scoped-lineup-links.ts";
import { programEvidenceLocator } from "./evidence.ts";
import { readProgramCandidate, type ProgramCandidateAuthority } from "./candidate-result.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

const normalize = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();
const fold = (value: string) => normalize(value).toLowerCase();
const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}<>]+$/u);
const attribute = z.string().regex(/^data-[a-z][a-z0-9-]{0,62}$/);
const marker = programEvidenceLocator.refine((value) => !value.includes(" > "));

function cleanHttps(value: string) {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.href === value
  );
}

const exactUrl = z.string().max(2048).refine(cleanHttps);

/** Approved meanings for the visible witnesses, independently of parser-supplied locations. */
export const programCandidateEvidenceAuthority = z.strictObject({
  editionText: label,
  editionMarker: z.strictObject({ attribute, value: label }).optional(),
  artistMarker: attribute.optional(),
  tickets: z.strictObject({ url: exactUrl, text: label }).optional(),
  admission: z
    .strictObject({
      headingText: label,
      headingMarker: marker,
      cardMarker: marker,
      productText: label,
      durationText: label,
      currency: label.max(12),
      checkoutUrl: exactUrl,
      buyText: label,
      soldOutText: label,
    })
    .refine(
      (value) =>
        fold(value.soldOutText) !== fold(value.productText) &&
        fold(value.soldOutText) !== fold(value.buyText),
    )
    .optional(),
});

type EvidenceAuthority = z.infer<typeof programCandidateEvidenceAuthority>;
type AdmissionAuthority = NonNullable<EvidenceAuthority["admission"]>;
type Selection = ReturnType<CheerioAPI>;

const locator = programEvidenceLocator;
const admissionProof = z.strictObject({
  scope: locator,
  heading: locator,
  cards: locator,
  product: locator,
  duration: locator,
  price: locator.optional(),
});
const proposal = z.strictObject({
  candidate: z.unknown(),
  sourceProof: z
    .strictObject({
      document: z.literal("entry"),
      scope: locator,
      edition: locator,
      interval: locator,
      lineup: z.strictObject({ scope: locator, items: locator }).optional(),
      ticketsLink: locator.optional(),
      admission: admissionProof.optional(),
    })
    .optional(),
});

const supported = new Set([
  "startDate",
  "endDate",
  "lineup",
  "status",
  "ticketsUrl",
  "ticketStatus",
]);
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" } as const;

function visibleText(html: CheerioAPI, selected: Selection) {
  const text = readVisibleLineupText(html, selected, renderedTicketText);
  if (!text || selected.attr("aria-labelledby") !== undefined) return;
  const aria = selected.attr("aria-label");
  if (aria === undefined || normalize(aria) === text) return text;
}

function namesCurrentYear(label: string, year: number) {
  const matches = label.match(/\b20\d{2}\b/g);
  return matches?.length === 1 && matches[0] === String(year);
}

function dottedInterval(text: string | undefined) {
  const parts = text && /^(\d{1,2})\s*[-–—]\s*(\d{1,2})\.(\d{2})\.(20\d{2})$/.exec(text);
  if (parts)
    return calendarInterval(Number(parts[4]), Number(parts[3]), Number(parts[1]), Number(parts[2]));
}

function sameNodes(left: Selection, right: Selection) {
  return (
    left.length === right.length && left.toArray().every((node, index) => node === right.get(index))
  );
}

function visibleLineupMatches(
  html: CheerioAPI,
  scope: Selection,
  proof: NonNullable<z.infer<typeof proposal>["sourceProof"]>["lineup"],
  attribute: string | undefined,
  lineup: string[],
) {
  if (!proof || !attribute || !lineup.length) return false;
  const group = htmlChildren(scope, proof.scope);
  if (group.length !== 1 || !admissionVisible(html, group)) return false;
  const items = htmlChildren(group, proof.items);
  const marked = scope.find("[" + attribute + "]");
  if (items.length !== lineup.length || !sameNodes(marked, items)) return false;
  const labels = items.toArray().map((node) => visibleText(html, html(node)));
  return (
    new Set(labels.map((label) => label && fold(label))).size === labels.length &&
    labels.every((label, index) => label === normalize(lineup[index]))
  );
}

function enabled(html: CheerioAPI, selected: Selection) {
  return (
    admissionEnabled(html, selected) &&
    !selected.is(".disabled") &&
    !selected.parents(".disabled").length
  );
}

function anchorDestination(selected: Selection, entryUrl: string) {
  if (selected.length !== 1 || !selected.is("a[href]")) return;
  const raw = selected.attr("href")!;
  const target = URL.parse(raw, entryUrl);
  return target && cleanHttps(target.href) && (raw === target.href || raw === target.pathname)
    ? target.href
    : undefined;
}

function priceMatches(text: string, unit: string) {
  const suffix = " " + normalize(unit);
  if (!text.endsWith(suffix)) return false;
  const amount = text.slice(0, -suffix.length);
  return /^(?:[1-9]\d{0,7}|[1-9]\d{0,2}(?: \d{3}){1,2})(?:[,.]\d{2})?$/.test(amount);
}

function readStock(
  html: CheerioAPI,
  entryUrl: string,
  year: number,
  proof: z.infer<typeof admissionProof>,
  authority: AdmissionAuthority,
) {
  const scope = html(proof.scope);
  const headingText = normalize(authority.headingText);
  const headings = html(authority.headingMarker).filter(
    (_, node) => visibleText(html, html(node)) === headingText,
  );
  if (
    scope.length !== 1 ||
    !admissionVisible(html, scope) ||
    !namesCurrentYear(authority.headingText, year) ||
    headings.length !== 1 ||
    !sameNodes(headings, htmlChildren(scope, proof.heading))
  )
    return;
  const cards = htmlChildren(scope, proof.cards);
  const marked = scope.find(authority.cardMarker);
  if (!cards.length || cards.length > 32 || !sameNodes(cards, marked)) return;
  const product = fold(authority.productText);
  const soldOutText = fold(authority.soldOutText);
  const soldOutHeading = product + " " + soldOutText;
  const products = [];
  for (const node of cards.toArray()) {
    const card = html(node);
    if (!admissionVisible(html, card)) continue;
    const heading = htmlChildren(card, proof.product);
    if (!sameNodes(heading, card.find("h1,h2,h3,h4,h5,h6"))) return;
    const headingText = visibleText(html, heading);
    if (!headingText) return;
    const name = fold(headingText);
    if (name === product || name === soldOutHeading) products.push({ card, name });
  }
  const [ordinary] = products;
  if (
    products.length !== 1 ||
    !ordinary ||
    visibleText(html, htmlChildren(ordinary.card, proof.duration)) !==
      normalize(authority.durationText)
  )
    return;
  const { card, name } = ordinary;
  const details = card.find("*");
  const links = card.find("a[href]");
  if (details.length > 150 || links.length > 16) return;
  const soldOutMarks = details
    .toArray()
    .filter((node) => fold(visibleText(html, html(node)) ?? "") === soldOutText);
  const soldOut =
    name === soldOutHeading ||
    soldOutMarks.some((node) => html(node).is("p,div,h2,h3,h4,h5,h6,li,[role=status]"));
  const buyText = fold(authority.buyText);
  const checkouts = links.toArray().flatMap((node) => {
    const link = html(node);
    if (!admissionVisible(html, link) || !enabled(html, link)) return [];
    const destination = anchorDestination(link, entryUrl);
    const text = visibleText(html, link);
    return destination === authority.checkoutUrl || (text && fold(text) === buyText)
      ? [{ destination, matches: text !== undefined && fold(text) === buyText }]
      : [];
  });
  if (soldOut) return checkouts.length === 0 ? "sold_out" : undefined;
  if (soldOutMarks.length) return;
  const price = proof.price && visibleText(html, htmlChildren(card, proof.price));
  if (
    price &&
    priceMatches(price, authority.currency) &&
    checkouts.length &&
    checkouts.every(({ destination, matches }) => destination === authority.checkoutUrl && matches)
  )
    return "available";
}

function factsMatch(
  candidate: FestivalCandidate,
  sourceProof: NonNullable<z.infer<typeof proposal>["sourceProof"]>,
  document: RecipeProgramDocument,
  authority: EvidenceAuthority,
  year: number,
) {
  const html = load(document.body);
  const canonical = html('link[rel~="canonical" i]');
  if (
    html("base[href]").length ||
    (canonical.length > 0 &&
      (canonical.length !== 1 ||
        !canonical.parent().is("head") ||
        canonical.attr("href") !== document.url))
  )
    return false;
  const scope = html(sourceProof.scope);
  if (
    scope.length !== 1 ||
    !admissionVisible(html, scope) ||
    !namesCurrentYear(authority.editionText, year) ||
    visibleText(html, htmlChildren(scope, sourceProof.edition)) !== normalize(authority.editionText)
  )
    return false;
  const editionMarker = authority.editionMarker;
  if (editionMarker) {
    const marked = html("[" + editionMarker.attribute + "]").filter(
      (_, node) => html(node).attr(editionMarker.attribute) === editionMarker.value,
    );
    if (!sameNodes(marked, scope)) return false;
  }
  const interval = dottedInterval(visibleText(html, htmlChildren(scope, sourceProof.interval)));
  if (
    !interval ||
    interval.year !== year ||
    (candidate.startDate !== undefined && candidate.startDate !== interval.startDate) ||
    (candidate.endDate !== undefined && candidate.endDate !== interval.endDate)
  )
    return false;
  if (
    candidate.lineup !== undefined &&
    !visibleLineupMatches(html, scope, sourceProof.lineup, authority.artistMarker, candidate.lineup)
  )
    return false;
  if (
    candidate.status !== undefined &&
    (candidate.status !== "partial" || candidate.lineup === undefined)
  )
    return false;
  if (candidate.ticketsUrl !== undefined) {
    const { ticketsLink } = sourceProof;
    const { tickets } = authority;
    if (!ticketsLink || !tickets || candidate.ticketsUrl !== tickets.url) return false;
    const link = htmlChildren(scope, ticketsLink);
    if (
      !enabled(html, link) ||
      visibleText(html, link) !== normalize(tickets.text) ||
      anchorDestination(link, document.url) !== tickets.url
    )
      return false;
  }
  return (
    candidate.ticketStatus === undefined ||
    (!!sourceProof.admission &&
      !!authority.admission &&
      readStock(html, document.url, year, sourceProof.admission, authority.admission) ===
        candidate.ticketStatus)
  );
}

/** Check candidate witnesses against the single captured entry without authorizing any new field. */
export function verifyProgramCandidateEvidence(
  value: unknown,
  document: RecipeProgramDocument,
  authority: ProgramCandidateAuthority & { evidenceAuthority: EvidenceAuthority },
) {
  const parsed = proposal.safeParse(value);
  if (!parsed.success) return blocked;
  const { stepId, ...capture } = document;
  if (stepId !== "entry" || capture.format !== "html" || !captureInput.safeParse(capture).success)
    return { status: "blocked" as const, reason: "programCaptureMismatch" as const };
  const decoded = readProgramCandidate(parsed.data.candidate, document, authority);
  if (decoded.status !== "decoded") return decoded;
  const evidence = programCandidateEvidenceAuthority.safeParse(authority.evidenceAuthority);
  const { candidate, fields } = decoded;
  const { sourceProof } = parsed.data;
  const { allowedFields } = authority;
  const missingDates =
    allowedFields.includes("startDate") &&
    allowedFields.includes("endDate") &&
    (candidate.startDate === undefined || candidate.endDate === undefined);
  const missingLineup =
    allowedFields.includes("lineup") &&
    candidate.lineup === undefined &&
    !candidate.warnings.length;
  if (
    !evidence.success ||
    !sourceProof ||
    missingDates ||
    missingLineup ||
    fields.some((field) => !supported.has(field)) ||
    !factsMatch(candidate, sourceProof, document, evidence.data, authority.editionYear)
  )
    return blocked;
  return { status: "verified" as const, candidate, fields };
}
