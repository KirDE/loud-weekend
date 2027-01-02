import { contains, type CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { z } from "zod";
import type { FestivalCandidate, FieldEvidence } from "../types.ts";
import { editionFactsIn, matchesEditionFactScope } from "../edition-facts.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import {
  admissionEnabled,
  admissionVisible,
  htmlChildren,
  readVisibleLineupText,
} from "../recipes/admission-evidence.ts";
import { programCaptureInputFor, sha256Text } from "../recipes/capture.ts";
import { calendarInterval } from "../recipes/closed-date-range.ts";
import type { RecipeCatalogueContext } from "../recipes/catalogue-context.ts";
import { readClosedDateStatement } from "../recipes/date-range-evidence.ts";
import {
  compactText,
  everyBranch,
  loadPage,
  nestsWithinLimit,
  withCompactText,
  withFoldedText,
} from "../recipes/page-branches.ts";
import type { RecipeBinding } from "../recipes/schema.ts";
import {
  copyVisibleDescendants,
  hasConsistentDateHeadings,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
} from "./candidate-edition-witness.ts";
import { programEvidenceLocator } from "./evidence.ts";
import { readProgramCandidate, type ProgramCandidateAuthority } from "./candidate-result.ts";
import { readSeparateLineupWitness, separateLineupAuthority } from "./candidate-lineup-witness.ts";
import { readStockStatement, stockStatementAuthority } from "./candidate-stock-statement.ts";
import {
  localityCandidateFields,
  readVisibleLocalityWitness,
  visibleLocalityAuthority,
  visibleLocalityProof,
} from "./candidate-locality-witness.ts";
import {
  catalogueTitleAuthority,
  catalogueTitleProof,
  readCatalogueTitleWitness,
} from "./candidate-title-witness.ts";
import { linkedTextAuthority, verifyProgramLinkedTextEvidence } from "./linked-text-evidence.ts";
import type { RecipeProgramDocument, RecipeProgramResult } from "./protocol.ts";
import {
  isDirectDiagnosticEntry,
  storedVerificationAuthority,
  verifyRoleBoundStoredCandidate,
  verifyStoredCandidate,
} from "./stored-verification.ts";
import { contradictingNotice, soldOutReview } from "./sold-out-notice.ts";
import { storedVerificationDiagnostic } from "./withheld-candidate.ts";
import { readStructuredEvent, structuredEventAuthority } from "./structured-event-evidence.ts";
import { editionFactsAuthority, verifyEditionFactsEvidence } from "./edition-facts-evidence.ts";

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
const ticketLinkAuthority = z.strictObject({
  url: exactUrl,
  text: label,
  scopeMarker: marker.optional(),
});

/** Approved meanings for the visible witnesses, independently of parser-supplied locations. */
export const programCandidateEvidenceAuthority = z
  .strictObject({
    archiveOnly: z.literal(true).optional(),
    camping: editionFactsAuthority.optional(),
    arrival: editionFactsAuthority.optional(),
    venue: editionFactsAuthority.optional(),
    overview: editionFactsAuthority.optional(),
    editionText: label.optional(),
    catalogueTitle: catalogueTitleAuthority.optional(),
    visibleLocality: visibleLocalityAuthority.optional(),
    linkedText: linkedTextAuthority.optional(),
    stockStatement: stockStatementAuthority.optional(),
    storedVerification: storedVerificationAuthority.optional(),
    dateStatement: z
      .strictObject({
        scopeMarker: marker,
        format: z.literal("spanishNamedMonthRange"),
        template: label.regex(/^[^{}]+\{year\}[^{}]+\{range\}[^{}]*$/u),
      })
      .optional(),
    editionMarker: z.strictObject({ attribute, value: label }).optional(),
    artistMarker: attribute.optional(),
    separateLineup: separateLineupAuthority.optional(),
    structuredEvent: structuredEventAuthority.optional(),
    tickets: ticketLinkAuthority.optional(),
    admission: z
      .strictObject({
        headingText: label,
        sectionMarker: marker,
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
  })
  .refine(
    ({
      archiveOnly,
      camping,
      arrival,
      venue,
      overview,
      catalogueTitle,
      visibleLocality,
      linkedText,
      stockStatement,
      storedVerification,
      editionText,
      dateStatement,
      ...other
    }) => {
      const specialized = [
        archiveOnly,
        camping,
        arrival,
        venue,
        overview,
        catalogueTitle,
        visibleLocality,
        linkedText,
        stockStatement,
        storedVerification,
      ].filter(Boolean).length;
      return specialized
        ? specialized === 1 && !editionText && !dateStatement && Object.keys(other).length === 0
        : (editionText === undefined) !== (dateStatement === undefined);
    },
  );

type EvidenceAuthority = z.infer<typeof programCandidateEvidenceAuthority>;
type AdmissionAuthority = NonNullable<EvidenceAuthority["admission"]>;
type Selection = ReturnType<CheerioAPI>;

const locator = programEvidenceLocator;
const nestedLineup = z.strictObject({ scope: locator, items: locator });
const separateLineup = z.strictObject({ kind: z.literal("separate"), scope: locator });
const admissionProof = z.strictObject({
  scope: locator,
  heading: locator,
  cards: locator,
  product: locator,
  duration: locator,
  price: locator.optional(),
});
const visibleProof = z.strictObject({
  document: z.literal("entry"),
  scope: locator,
  edition: locator.optional(),
  interval: locator,
  lineup: z.union([nestedLineup, separateLineup]).optional(),
  ticketsLink: locator.optional(),
  admission: admissionProof.optional(),
});
const proposal = z.strictObject({
  candidate: z.unknown(),
  sourceProof: z.union([visibleProof, catalogueTitleProof, visibleLocalityProof]).optional(),
});

const supported = new Set([
  "startDate",
  "endDate",
  "city",
  "lineup",
  "status",
  "ticketsUrl",
  "ticketStatus",
]);
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" } as const;
const MAX_SCOPED_TICKET_LINKS = 32;
const MAX_EVIDENCE_EXCERPT_LENGTH = 2000;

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

function hasConsistentVisibleIntervals(
  html: CheerioAPI,
  scope: Selection,
  expected: NonNullable<ReturnType<typeof dottedInterval>>,
  readInterval: typeof dottedInterval,
) {
  if (scope.find("*").length > MAX_SCOPED_EVIDENCE_ELEMENTS) return false;
  const copy = copyVisibleDescendants(html, scope);
  return withCompactText(copy.find("*").add(copy), (text) => /\d/.test(text))
    .toArray()
    .every((node) => {
      const element = html(node);
      if (!readInterval(normalize(element.text()))) return true;
      const interval = readInterval(renderedTicketText(element));
      return (
        !interval ||
        (interval.startDate === expected.startDate && interval.endDate === expected.endDate)
      );
    });
}

function sameNodes(left: Selection, right: Selection) {
  return (
    left.length === right.length && left.toArray().every((node, index) => node === right.get(index))
  );
}

function readVerifiedLineup(
  html: CheerioAPI,
  scope: Selection,
  proof: z.infer<typeof nestedLineup> | undefined,
  attribute: string | undefined,
  lineup: string[],
) {
  if (!proof || !attribute || !lineup.length) return;
  const group = htmlChildren(scope, proof.scope);
  if (group.length !== 1 || !admissionVisible(html, group)) return;
  const items = htmlChildren(group, proof.items);
  const marked = scope.find("[" + attribute + "]");
  if (items.length !== lineup.length || !sameNodes(marked, items)) return;
  const labels = items.toArray().map((node) => visibleText(html, html(node)));
  if (
    new Set(labels.map((label) => label && fold(label))).size === labels.length &&
    labels.every((label, index) => label === normalize(lineup[index]))
  )
    return labels.join(" | ");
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

function readVerifiedTicketLink(
  html: CheerioAPI,
  dateScope: Selection,
  path: string,
  authority: NonNullable<EvidenceAuthority["tickets"]>,
  entryUrl: string,
) {
  const text = normalize(authority.text);
  let link = htmlChildren(dateScope, path);
  if (authority.scopeMarker) {
    const scope = html(authority.scopeMarker);
    const [rangeRegion] = dateScope;
    const [ticketRegion] = scope;
    if (
      scope.length !== 1 ||
      !scope.closest("body").length ||
      !admissionVisible(html, scope) ||
      scope.find("*").length > MAX_SCOPED_EVIDENCE_ELEMENTS ||
      rangeRegion === ticketRegion ||
      contains(rangeRegion, ticketRegion) ||
      contains(ticketRegion, rangeRegion)
    )
      return;
    const candidates = scope.find("a[href]");
    if (candidates.length > MAX_SCOPED_TICKET_LINKS) return;
    link = candidates.filter((_, node) => {
      const candidate = html(node);
      return (
        admissionVisible(html, candidate) &&
        normalize(renderedTicketText(copyVisibleDescendants(html, candidate))) === text
      );
    });
    const [target] = link;
    if (link.length !== 1 || !htmlChildren(scope, path).toArray().includes(target)) return;
  }
  const linkText = visibleText(html, link);
  const target = anchorDestination(link, entryUrl);
  if (linkText === text && enabled(html, link) && target === authority.url)
    return [linkText, target].join(" | ");
}

function priceMatches(text: string, unit: string) {
  const suffix = " " + normalize(unit);
  if (!text.endsWith(suffix)) return false;
  const amount = text.slice(0, -suffix.length);
  return /^(?:[1-9]\d{0,7}|[1-9]\d{0,2}(?: \d{3}){1,2})(?:[,.]\d{2})?$/.test(amount);
}

/** Find the headings whose closest section holds a card, reading a section shared by many of them once. */
function headingsWithCards(html: CheerioAPI, authority: AdmissionAuthority) {
  const headingText = normalize(authority.headingText);
  const compactHeading = compactText(headingText);
  const headings = withCompactText(
    html(authority.headingMarker),
    (text) => text === compactHeading,
  );
  if (!nestsWithinLimit(headings)) return;
  const holders = new Set<AnyNode>();
  const parents = html(authority.cardMarker)
    .toArray()
    .flatMap(({ parent }) => parent ?? []);
  everyBranch(html(parents), new WeakMap(), (part) => Boolean(holders.add(part)), true);
  const besideCards = new Map<AnyNode | null, boolean>();
  everyBranch(headings, new WeakMap(), (part) => {
    const isSection = html(part).is("section, " + authority.sectionMarker);
    besideCards.set(part, isSection ? holders.has(part) : !!besideCards.get(part.parent));
    return true;
  });
  return headings.filter(
    (_, node) => !!besideCards.get(node) && visibleText(html, html(node)) === headingText,
  );
}

function readStock(
  html: CheerioAPI,
  entryUrl: string,
  year: number,
  proof: z.infer<typeof admissionProof>,
  authority: AdmissionAuthority,
) {
  const headings = headingsWithCards(html, authority);
  if (headings?.length !== 1) return;
  const enclosing = new Set<AnyNode>(headings.parents().toArray());
  const scope = html(proof.scope)
    .filter(authority.sectionMarker)
    .filter((_, node) => enclosing.has(node));
  if (
    scope.length !== 1 ||
    !admissionVisible(html, scope) ||
    !namesCurrentYear(authority.headingText, year) ||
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
    const text = visibleText(html, heading);
    if (!text) return;
    const name = fold(text);
    if (name === product || name === soldOutHeading) products.push({ card, name, text });
  }
  const [ordinary] = products;
  if (products.length !== 1 || !ordinary) return;
  const { card, name } = ordinary;
  const duration = visibleText(html, htmlChildren(card, proof.duration));
  if (duration !== normalize(authority.durationText)) return;
  const details = card.find("*");
  const links = card.find("a[href]");
  if (details.length > 150 || links.length > 16) return;
  const soldOutMarks = withFoldedText(details, soldOutText)
    .toArray()
    .filter((node) => fold(visibleText(html, html(node)) ?? "") === soldOutText);
  const soldOutMark = soldOutMarks.find((node) =>
    html(node).is("p,div,h2,h3,h4,h5,h6,li,[role=status]"),
  );
  const soldOut = name === soldOutHeading || soldOutMark !== undefined;
  const buyText = fold(authority.buyText);
  const checkouts = links.toArray().flatMap((node) => {
    const link = html(node);
    if (!admissionVisible(html, link) || !enabled(html, link)) return [];
    const destination = anchorDestination(link, entryUrl);
    const text = visibleText(html, link);
    return destination === authority.checkoutUrl || (text && fold(text) === buyText)
      ? [{ destination, text, matches: text !== undefined && fold(text) === buyText }]
      : [];
  });
  const productExcerpt = [visibleText(html, headings), ordinary.text, duration];
  if (soldOut) {
    if (checkouts.length) return;
    if (soldOutMark && name !== soldOutHeading)
      productExcerpt.push(visibleText(html, html(soldOutMark)));
    return { status: "sold_out", excerpt: productExcerpt.join(" | ") } as const;
  }
  if (soldOutMarks.length) return;
  const price = proof.price && visibleText(html, htmlChildren(card, proof.price));
  if (
    price &&
    priceMatches(price, authority.currency) &&
    checkouts.length &&
    checkouts.every(({ destination, matches }) => destination === authority.checkoutUrl && matches)
  )
    return {
      status: "available",
      excerpt: [...productExcerpt, price, checkouts[0].text, checkouts[0].destination].join(" | "),
    } as const;
}

function readVerifiedExcerpts(
  candidate: FestivalCandidate,
  sourceProof: z.infer<typeof visibleProof>,
  document: RecipeProgramDocument,
  authority: EvidenceAuthority,
  year: number,
): Partial<Record<FieldEvidence["field"], string>> | undefined {
  const html = loadPage(document.body);
  const canonical = html('link[rel~="canonical" i]');
  if (
    html("base[href]").length ||
    (canonical.length > 0 &&
      (canonical.length !== 1 ||
        !canonical.parent().is("head") ||
        canonical.attr("href") !== document.url))
  )
    return;
  const scope = html(sourceProof.scope);
  if (scope.length !== 1 || !admissionVisible(html, scope)) return;
  const { dateStatement, editionText } = authority;
  const edition =
    sourceProof.edition && visibleText(html, htmlChildren(scope, sourceProof.edition));
  if (dateStatement) {
    if (
      sourceProof.edition ||
      !scope.closest("body").length ||
      !sameNodes(html(dateStatement.scopeMarker), scope)
    )
      return;
  } else if (
    !editionText ||
    !namesCurrentYear(editionText, year) ||
    edition !== normalize(editionText)
  ) {
    return;
  }
  const editionMarker = authority.editionMarker;
  if (editionMarker) {
    const marked = html("[" + editionMarker.attribute + "]").filter(
      (_, node) => html(node).attr(editionMarker.attribute) === editionMarker.value,
    );
    if (!sameNodes(marked, scope)) return;
  }
  const readInterval: typeof dottedInterval = dateStatement
    ? (value) => (value ? readClosedDateStatement(value, dateStatement) : undefined)
    : dottedInterval;
  const intervalText = visibleText(html, htmlChildren(scope, sourceProof.interval));
  const interval = readInterval(intervalText);
  if (
    !interval ||
    interval.year !== year ||
    (candidate.startDate !== undefined && candidate.startDate !== interval.startDate) ||
    (candidate.endDate !== undefined && candidate.endDate !== interval.endDate) ||
    !hasConsistentVisibleIntervals(html, scope, interval, readInterval) ||
    (dateStatement && !hasConsistentDateHeadings(html, interval, readInterval))
  )
    return;
  const dates = [edition, intervalText].filter(Boolean).join(" | ");
  const excerpts: Partial<Record<FieldEvidence["field"], string>> = {
    startDate: dates,
    endDate: dates,
  };
  const event =
    authority.structuredEvent &&
    readStructuredEvent(html, document.url, interval, authority.structuredEvent);
  if (event?.status === "invalid") return;
  let structuredLineup = false;
  if (event?.status === "verified") {
    if (event.city !== candidate.city) return;
    if (event.city) excerpts.city = [event.excerpt, event.city].join(" | ");
    if (event.lineup.length) {
      const { lineup } = candidate;
      if (
        lineup?.length !== event.lineup.length ||
        !event.lineup.every((name, index) => name === lineup[index])
      )
        return;
      excerpts.lineup = [event.excerpt, ...event.lineup].join(" | ");
      structuredLineup = true;
    }
  }
  const lineupProof = sourceProof.lineup;
  if (!structuredLineup && authority.separateLineup) {
    const { separateLineup } = authority;
    if (
      (lineupProof &&
        (!("kind" in lineupProof) || lineupProof.scope !== separateLineup.scopeMarker)) ||
      (candidate.lineup !== undefined && !lineupProof)
    )
      return;
    const labels = readSeparateLineupWitness(
      html,
      scope,
      separateLineup,
      year,
      MAX_SCOPED_EVIDENCE_ELEMENTS,
    );
    if (
      !labels ||
      labels.length !== (candidate.lineup?.length ?? 0) ||
      !labels.every((name, index) => normalize(name) === normalize(candidate.lineup![index]))
    )
      return;
    if (labels.length) excerpts.lineup = labels.map(normalize).join(" | ");
  } else if (!structuredLineup && lineupProof && "kind" in lineupProof) {
    return;
  } else if (!structuredLineup && candidate.lineup !== undefined) {
    const lineup = readVerifiedLineup(
      html,
      scope,
      lineupProof && "items" in lineupProof ? lineupProof : undefined,
      authority.artistMarker,
      candidate.lineup,
    );
    if (!lineup) return;
    excerpts.lineup = lineup;
  }
  if (
    candidate.status !== undefined &&
    (candidate.status !== "partial" || excerpts.lineup === undefined || structuredLineup)
  )
    return;
  excerpts.status = excerpts.lineup;
  if (candidate.ticketsUrl !== undefined) {
    const { ticketsLink } = sourceProof;
    const { tickets } = authority;
    if (!ticketsLink || !tickets || candidate.ticketsUrl !== tickets.url) return;
    const ticketLink = readVerifiedTicketLink(html, scope, ticketsLink, tickets, document.url);
    if (!ticketLink) return;
    excerpts.ticketsUrl = ticketLink;
  }
  if (candidate.ticketStatus !== undefined) {
    if (!sourceProof.admission || !authority.admission) return;
    const stock = readStock(html, document.url, year, sourceProof.admission, authority.admission);
    if (stock?.status !== candidate.ticketStatus) return;
    excerpts.ticketStatus = stock.excerpt;
  }
  return excerpts;
}

const billing = z.object({
  candidate: z.object({
    headliners: z.unknown().optional(),
    lineup: z.unknown().optional(),
    artistListMode: z.unknown().optional(),
  }),
});

/** A list without the additive mode replaces the whole bill. */
function replacesBill(value: unknown) {
  const { data } = billing.safeParse(value);
  if (!data) return false;
  const { headliners, lineup, artistListMode } = data.candidate;
  return (headliners !== undefined || lineup !== undefined) && artistListMode !== "additive";
}

/** Check candidate witnesses against the approved captures without authorizing any new field. */
export function verifyProgramCandidateEvidence(
  value: unknown,
  documents: readonly RecipeProgramDocument[],
  authority: ProgramCandidateAuthority & { evidenceAuthority: EvidenceAuthority },
  baseline?: RecipeCatalogueContext | null,
  binding?: RecipeBinding,
  verification?: RecipeProgramResult,
) {
  const [document, child, terminal] = documents;
  if (!document || (documents.length > 3 && !binding?.pageSequence)) return blocked;
  if (binding?.lineupPage === "excerpt" && replacesBill(value)) return blocked;
  const entryMaxBytes = binding?.entryMaxBytes;
  const evidence = programCandidateEvidenceAuthority.safeParse(authority.evidenceAuthority);
  if (!evidence.success) return blocked;
  const { archiveOnly } = evidence.data;
  if (!matchesEditionFactScope(evidence.data, authority.allowedFields)) return blocked;
  const facts = editionFactsIn(evidence.data);
  if (facts) {
    const parsed = proposal.safeParse(value);
    if (
      !parsed.success ||
      parsed.data.sourceProof ||
      child ||
      terminal ||
      entryMaxBytes ||
      binding?.entryFetchPath
    )
      return blocked;
    return verifyEditionFactsEvidence(
      facts.kind,
      parsed.data.candidate,
      document,
      authority,
      facts.value,
      baseline,
      verification,
    );
  }
  const { storedVerification } = evidence.data;
  const diagnostic = storedVerification?.diagnosticOnly;
  if (Boolean(archiveOnly || diagnostic) !== (authority.allowedFields.length === 0)) return blocked;
  if (
    diagnostic &&
    (!binding ||
      baseline?.version !== 4 ||
      baseline.year !== authority.editionYear ||
      binding.editionYear !== authority.editionYear ||
      binding.origin + binding.entryPath !== document.url ||
      !isDirectDiagnosticEntry(binding) ||
      entryMaxBytes)
  )
    return blocked;
  if (storedVerification?.documentRoles) {
    const parsed = proposal.safeParse(value);
    const version =
      storedVerification.completeCandidate && authority.allowedFields.includes("city") ? 5 : 4;
    if (!parsed.success || parsed.data.sourceProof || !binding || baseline?.version !== version)
      return blocked;
    return verifyRoleBoundStoredCandidate(
      parsed.data.candidate,
      documents,
      binding,
      { ...authority, evidenceAuthority: { storedVerification } },
      verification,
    );
  }
  if (evidence.data.linkedText) {
    if (terminal) return blocked;
    const linked = verifyProgramLinkedTextEvidence(
      value,
      document,
      child,
      authority,
      evidence.data.linkedText,
    );
    return linked.status === "verified" ? { ...linked, catalogueTitleInterval: undefined } : linked;
  }
  if (child || terminal) return blocked;
  const parsed = proposal.safeParse(value);
  if (!parsed.success) return blocked;
  const { stepId, ...capture } = document;
  const captureSchema = programCaptureInputFor(archiveOnly ? entryMaxBytes : undefined);
  if (stepId !== "entry" || capture.format !== "html" || !captureSchema.safeParse(capture).success)
    return { status: "blocked" as const, reason: "programCaptureMismatch" as const };
  if (evidence.data.storedVerification)
    return parsed.data.sourceProof
      ? blocked
      : verifyStoredCandidate(
          parsed.data.candidate,
          document,
          authority,
          verification,
          storedVerification,
        );
  const decoded = readProgramCandidate(parsed.data.candidate, document, authority);
  if (evidence.data.stockStatement) {
    if (
      parsed.data.sourceProof ||
      authority.allowedFields.length !== 1 ||
      authority.allowedFields[0] !== "ticketStatus"
    )
      return blocked;
    if (decoded.status === "blocked") return decoded;
    if (decoded.status === "decoded" && decoded.candidate.ticketStatus !== "sold_out")
      return blocked;
    const statement = readStockStatement(
      document,
      evidence.data.stockStatement,
      authority.editionYear,
    );
    const changed = statement.status === "unverified" && statement.changedEditorialSha256;
    if (decoded.status === "diagnostic" && !changed) return decoded;
    const { candidate } = decoded;
    if (
      decoded.status === "diagnostic" ||
      statement.status !== "verified" ||
      candidate.warnings.length
    ) {
      const { ticketStatus: _stock, fieldEditionYears: _fieldYears, ...retained } = candidate;
      return {
        status: "diagnostic" as const,
        candidate: {
          ...retained,
          observedEditionYears: [],
          evidence: [],
          warnings: [
            changed
              ? "The official ticket article has changed editorial text. Evidence reference " +
                changed
              : "The reviewed whole-event ticket stock statement could not be verified",
          ],
        },
      };
    }
    return {
      status: "verified" as const,
      candidate,
      fields: decoded.fields,
      catalogueTitleInterval: undefined,
      verifiedEvidence: [
        {
          field: "ticketStatus" as const,
          sourceUrl: document.url,
          observedAt: document.observedAt,
          contentHash: sha256Text(document.body),
          excerpt: statement.excerpt,
          adapter: "recipe-program",
        },
      ],
    };
  }
  const { catalogueTitle: titled, visibleLocality: locality } = evidence.data;
  if (archiveOnly && parsed.data.sourceProof) return blocked;
  if (decoded.status !== "decoded") {
    return (titled || locality) && decoded.status === "diagnostic" ? blocked : decoded;
  }
  const { candidate, fields } = decoded;
  if (archiveOnly)
    return {
      status: "verified" as const,
      candidate,
      fields,
      verifiedEvidence: [],
      catalogueTitleInterval: undefined,
    };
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
    !sourceProof ||
    missingDates ||
    missingLineup ||
    fields.some((field) => !supported.has(field))
  )
    return blocked;
  const title =
    titled &&
    "kind" in sourceProof &&
    sourceProof.kind === "catalogueTitle" &&
    allowedFields.length === 1 &&
    allowedFields[0] === "lineup" &&
    fields.length === 1 &&
    fields[0] === "lineup" &&
    baseline?.year === authority.editionYear
      ? readCatalogueTitleWitness(document, candidate, titled, sourceProof, baseline)
      : undefined;
  let excerpts: ReturnType<typeof readVerifiedExcerpts>;
  if (locality) {
    if (
      !("kind" in sourceProof) ||
      sourceProof.kind !== "visibleLocality" ||
      baseline?.version !== 5 ||
      baseline.year !== authority.editionYear ||
      allowedFields.length !== localityCandidateFields.length ||
      fields.length !== localityCandidateFields.length ||
      !localityCandidateFields.every(
        (field) => allowedFields.includes(field) && fields.includes(field),
      )
    )
      return blocked;
    excerpts = readVisibleLocalityWitness(document, candidate, locality, authority.editionYear);
  } else if (titled || "kind" in sourceProof) {
    excerpts = title && { lineup: title.excerpt };
  } else {
    excerpts = readVerifiedExcerpts(
      candidate,
      sourceProof,
      document,
      evidence.data,
      authority.editionYear,
    );
  }
  if (!excerpts) return blocked;
  const contentHash = sha256Text(document.body);
  const verifiedEvidence: FieldEvidence[] = [];
  for (const field of fields) {
    const excerpt = excerpts[field];
    if (!excerpt) return blocked;
    verifiedEvidence.push({
      field,
      sourceUrl: document.url,
      observedAt: document.observedAt,
      contentHash,
      excerpt: excerpt.slice(0, MAX_EVIDENCE_EXCERPT_LENGTH).toWellFormed(),
      adapter: "recipe-program",
    });
  }
  // The review of this path knows only a result as a whole, so a contradiction withholds all of it.
  const notice = contradictingNotice(candidate, documents, authority);
  if (notice)
    return storedVerificationDiagnostic({
      ...candidate,
      warnings: [...candidate.warnings, soldOutReview(notice)],
    });
  return {
    status: "verified" as const,
    candidate,
    fields,
    verifiedEvidence,
    ...(title && { catalogueTitleInterval: title.interval }),
  };
}
