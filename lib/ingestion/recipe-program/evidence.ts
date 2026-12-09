import { load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import type { FestivalCandidate } from "../types.ts";
import {
  admissionEnabled,
  admissionVisible,
  readNamedDateRange,
} from "../recipes/admission-evidence.ts";
import { captureTimestamp, sha256Text } from "../recipes/capture.ts";
import type { diagnoseRecipeReplay } from "../recipes/replay.ts";
import { MAX_DOCUMENT_URL_LENGTH, MAX_FIELD_VALUES } from "../recipes/schema.ts";
import { readVisibleLineupText } from "../recipes/scoped-lineup-links.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

type Selection = ReturnType<CheerioAPI>;
type LineupObservation = NonNullable<
  ReturnType<typeof diagnoseRecipeReplay>["observations"]["lineup"]
>;

export type ProgramLineupAuthority = {
  sourceUrl: string;
  festivalSlug: string;
  editionYear: number;
  allowedFields: readonly string[];
  artistPathPrefix: string;
  continuationText: string;
};

const name = z.string().min(1).max(100);
const url = z.string().min(1).max(MAX_DOCUMENT_URL_LENGTH);
const isoDate = z.string().regex(/^20\d{2}-\d{2}-\d{2}$/);
const publicationFields = ["startDate", "endDate", "lineup"] as const;
const fieldEvidence = z.strictObject({
  field: z.enum(publicationFields),
  sourceUrl: url,
  observedAt: captureTimestamp,
  excerpt: z.string().max(500).optional(),
});
const lineupCandidate = z.strictObject({
  schemaVersion: z.literal(1),
  festivalSlug: z.string().max(100),
  sourceUrl: url,
  fetchedAt: captureTimestamp,
  evidence: z.array(fieldEvidence).length(publicationFields.length),
  warnings: z.array(z.string()).length(0),
  observedEditionYears: z.tuple([z.number().int().min(2000).max(2099)]),
  startDate: isoDate,
  endDate: isoDate,
  lineup: z.array(name).min(1).max(MAX_FIELD_VALUES),
  artistListMode: z.literal("additive"),
  lineupScope: z.literal("announcement"),
}) satisfies z.ZodType<FestivalCandidate>;

// These locators identify supplied witnesses. The approved program still chooses the markup and extracts the proposal.
const locatorPart = "(?:[a-z][a-z0-9-]*|[.#][a-zA-Z_][a-zA-Z0-9_-]*)";
export const programEvidenceLocator = z
  .string()
  .max(120)
  .regex(new RegExp(`^${locatorPart}(?: > ${locatorPart}){0,3}$`));
const marker = z.strictObject({
  selector: programEvidenceLocator,
  text: z.string().min(1).max(200),
});
const item = z.strictObject({ value: name, url, href: url });
const envelope = z.strictObject({
  candidate: lineupCandidate,
  sourceProof: z.strictObject({
    document: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    scope: programEvidenceLocator,
    heading: marker,
    continuation: marker,
    interval: z.strictObject({
      startDate: isoDate,
      endDate: isoDate,
      selector: programEvidenceLocator,
      cardCount: z.number().int().min(1).max(MAX_FIELD_VALUES),
      rangeText: z.string().min(1).max(80),
    }),
    items: z.array(item).min(1).max(MAX_FIELD_VALUES),
  }),
});

/** Locate the interval in a parsed result before sealing or replaying its payload. */
export function programLineupDateSelector(value: unknown) {
  const parsed = envelope.safeParse(value);
  return parsed.success ? parsed.data.sourceProof.interval.selector : undefined;
}

export const programLineupFailureReason = z.enum([
  "programCandidateOutOfScope",
  "programCaptureMismatch",
  "programLineupUnproven",
]);
type Reason = z.infer<typeof programLineupFailureReason>;
const blocked = (reason: Reason) => ({ status: "blocked" as const, reason });
const normalize = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim();
const identity = (text: string) => normalize(text).toLowerCase();

function visible(html: CheerioAPI, selected: Selection) {
  if (!admissionVisible(html, selected)) return false;
  const opacity = /^(?:0+(?:\.0*)?|\.0+)%?(?:\s*!important)?$/iu;
  return [...selected.parents().toArray(), ...selected.toArray()].every(
    (node) => !opacity.test(html(node).css("opacity")?.trim() ?? ""),
  );
}

function witnessText(html: CheerioAPI, selected: Selection) {
  if (
    !visible(html, selected) ||
    selected.attr("aria-labelledby") !== undefined ||
    selected
      .find("*")
      .toArray()
      .some((part) => !visible(html, html(part)))
  )
    return;
  const text = readVisibleLineupText(html, selected, renderedTicketText);
  const aria = selected.attr("aria-label");
  if (aria === undefined || normalize(aria) === text) return text;
}

function overlaps(left: Selection, right: Selection) {
  return left.is(right) || left.parents().is(right) || right.parents().is(left);
}

function visibleInterval(text: string | undefined, range: string) {
  if (!text?.startsWith(range)) return;
  const rest = text.slice(range.length);
  if (rest && !/^ [\p{P}\p{S}] [^\p{N}]+$/u.test(rest)) return;
  const parts = /^(\d{1,2})\.?\s*[-–—&]\s*(\d{1,2})\.? ([A-Za-z]+) (20\d{2})$/u.exec(range);
  return parts && readNamedDateRange([`${parts[1]} - ${parts[2]} ${parts[3]} ${parts[4]}`]);
}

function confirmItems(
  html: CheerioAPI,
  scope: Selection,
  source: URL,
  prefix: string,
  items: z.infer<typeof item>[],
) {
  const paths = new Set<string>();
  const names = new Set<string>();
  let index = 0;
  for (const node of scope.find("a[href]").toArray()) {
    const link = html(node);
    if (!visible(html, link)) continue;
    const href = link.attr("href") ?? "";
    const target = URL.parse(href, source);
    if (!target || !target.pathname.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    const proposed = items[index++];
    if (
      !proposed ||
      proposed.href !== href ||
      proposed.url !== target.href ||
      target.origin !== source.origin ||
      !target.pathname.startsWith(prefix) ||
      (href !== target.pathname && href !== target.origin + target.pathname) ||
      !/^[a-z0-9-]+\/?$/i.test(target.pathname.slice(prefix.length)) ||
      link.attr("aria-labelledby") !== undefined ||
      !admissionEnabled(html, link)
    )
      return false;

    const displayed = link.clone();
    displayed
      .find("*")
      .filter((_, part) => !visible(html, html(part)))
      .remove();
    const value = normalize(renderedTicketText(displayed));
    const aria = link.attr("aria-label");
    const key = identity(value);
    const path = target.pathname.replace(/\/$/, "").toLowerCase();
    if (
      !value ||
      proposed.value !== value ||
      /[<>]|\p{Cc}|\b(?:tba|20\d{2})\b/iu.test(value) ||
      (aria !== undefined && normalize(aria) !== value) ||
      paths.has(path) ||
      names.has(key)
    )
      return false;
    paths.add(path);
    names.add(key);
  }
  return index === items.length;
}

/** Project only the lineup lane from a program's proposal and exact, host-retained capture. */
export function verifyProgramLineupEvidence(
  output: unknown,
  document: RecipeProgramDocument,
  authority: ProgramLineupAuthority,
): { status: "verified"; observation: LineupObservation } | ReturnType<typeof blocked> {
  const proposal = envelope.safeParse(output);
  if (!proposal.success || !authority.allowedFields.includes("lineup")) {
    return blocked("programCandidateOutOfScope");
  }
  const { candidate, sourceProof: proof } = proposal.data;
  const { sourceUrl, festivalSlug, editionYear, artistPathPrefix, continuationText } = authority;
  const source = URL.parse(sourceUrl);
  if (
    source?.protocol !== "https:" ||
    sourceUrl !== source.origin + source.pathname ||
    document.format !== "html" ||
    document.url !== sourceUrl ||
    proof.document !== document.stepId ||
    candidate.sourceUrl !== document.url ||
    candidate.fetchedAt !== document.observedAt ||
    candidate.festivalSlug !== festivalSlug ||
    candidate.observedEditionYears[0] !== editionYear ||
    new Set(candidate.evidence.map(({ field }) => field)).size !== publicationFields.length ||
    candidate.evidence.some(
      ({ sourceUrl, observedAt }) =>
        sourceUrl !== document.url || observedAt !== document.observedAt,
    )
  )
    return blocked("programCaptureMismatch");

  const html = load(document.body);
  const canonical = html('link[rel~="canonical" i]');
  if (
    html("base[href]").length ||
    canonical.length !== 1 ||
    !canonical.parent().is("head") ||
    canonical.attr("href") !== document.url
  )
    return blocked("programCaptureMismatch");

  const scope = html(proof.scope);
  const heading = scope.find(proof.heading.selector);
  const continuation = scope.find(proof.continuation.selector);
  const dateNodes = html(proof.interval.selector).filter((_, node) => visible(html, html(node)));
  const dates = visibleInterval(witnessText(html, dateNodes), proof.interval.rangeText);
  if (
    scope.length !== 1 ||
    !scope.closest("body").length ||
    !visible(html, scope) ||
    !heading.is("h1,h2,h3,h4,h5,h6") ||
    overlaps(heading, continuation) ||
    overlaps(heading, dateNodes) ||
    overlaps(continuation, dateNodes) ||
    witnessText(html, heading) !== proof.heading.text ||
    proof.heading.text.match(/\b20\d{2}\b/g)?.join() !== String(editionYear) ||
    !/\p{L}/u.test(proof.heading.text) ||
    witnessText(html, continuation) !== proof.continuation.text ||
    proof.continuation.text !== normalize(continuationText) ||
    !dateNodes.closest("body").length ||
    !dates ||
    !dates.startDate.startsWith(`${editionYear}-`) ||
    dates.startDate !== proof.interval.startDate ||
    dates.endDate !== proof.interval.endDate ||
    candidate.startDate !== dates.startDate ||
    candidate.endDate !== dates.endDate ||
    !/^\/(?:[A-Za-z0-9_-]+\/)+$/.test(artistPathPrefix) ||
    proof.interval.cardCount !== proof.items.length ||
    candidate.lineup.length !== proof.items.length ||
    !proof.items.every(
      ({ value }, index) => identity(value) === identity(candidate.lineup[index]),
    ) ||
    !confirmItems(html, scope, source, artistPathPrefix, proof.items)
  )
    return blocked("programLineupUnproven");

  const { items, continuation: note, heading: edition, scope: sectionSelector } = proof;
  const value = items.map(({ value }) => value);
  const { startDate, endDate, cardCount, selector } = proof.interval;
  return {
    status: "verified",
    observation: {
      value,
      items: value.map((value, matchIndex) => ({ value, matchIndex })),
      evidence: {
        url: document.url,
        observedAt: document.observedAt,
        documentSha256: sha256Text(document.body),
        stepId: document.stepId,
      },
      editionProof: {
        scope: "htmlSection",
        sectionSelector,
        editionReader: { kind: "html", selector: edition.selector },
        valueReader: { kind: "html", selector: "a" },
        observedYear: editionYear,
      },
      sectionProof: {
        sectionSelector,
        editionSelector: edition.selector,
        fieldSelector: "a",
        observedYear: editionYear,
      },
      interval: { startDate, endDate, cardCount, selector },
      scopedLinks: { scope: sectionSelector, continuation: note, items },
    },
  };
}
