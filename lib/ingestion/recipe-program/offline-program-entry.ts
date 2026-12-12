import { isDeepStrictEqual } from "node:util";
import { contains, load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import { editionDateProblem, isCalendarDate } from "../../domain/edition-dates.ts";
import { admissionVisible, htmlChildren } from "../recipes/admission-evidence.ts";
import { captureIdentity, sha256Text } from "../recipes/capture.ts";
import { programCaptureInput } from "../recipes/program-captures.ts";
import { recipeBinding, recipeEntryFetchUrl, recipeProgram } from "../recipes/schema.ts";
import { verifySealedProgramCaptures } from "../recipes/sealed-replay.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import type { FieldEvidence } from "../types.ts";
import {
  copyVisibleDescendants,
  hasCurrentEditionMarkers,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
} from "./candidate-edition-witness.ts";
import { readVerifiedTicketLink, ticketLinkAuthority } from "./candidate-evidence.ts";
import { readProgramCandidate } from "./candidate-result.ts";
import { programEvidenceLocator } from "./evidence.ts";
import { runnerForBinding } from "./runner.ts";

const fields = ["startDate", "endDate", "status", "ticketStatus", "ticketsUrl"] as const;
const proposal = z.strictObject({ candidate: z.unknown() });
const authoritySchema = z.strictObject({
  sourceUrl: captureIdentity.shape.url,
  festivalSlug: z.string().min(1).max(100),
  editionYear: z.int().min(2000).max(2099),
  datePair: z.strictObject({
    primary: programEvidenceLocator,
    corroborating: programEvidenceLocator,
    editorialScope: programEvidenceLocator,
    headingPrefix: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[^\p{Cc}<>]+$/u),
    format: z.literal("dayMonthYearSlash"),
  }),
  navigation: ticketLinkAuthority.extend({
    scopeMarker: programEvidenceLocator,
    link: programEvidenceLocator,
  }),
});
type Authority = z.infer<typeof authoritySchema>;
type Selection = ReturnType<CheerioAPI>;
const badCapture = { status: "blocked", reason: "programCaptureMismatch" } as const;
const badWitness = { status: "blocked", reason: "programCandidateEvidenceUnproven" } as const;

function matchesPhysicalDocument(html: CheerioAPI, url: string) {
  const canonical = html('link[rel~="canonical" i]');
  const og = html('meta[property="og:url" i]');
  return (
    !html("base[href]").length &&
    canonical.length === 1 &&
    canonical.parent().is("head") &&
    canonical.attr("href") === url &&
    (!og.length || (og.length === 1 && og.parent().is("head") && og.attr("content") === url))
  );
}

const headings = 'h1,h2,h3,h4,h5,h6,[role~="heading" i]';
const inactive = "dialog:not([open]),details:not([open]),textarea,select";

function activeEditionBranch(html: CheerioAPI, scope: Selection, year: number) {
  return (
    scope.length === 1 &&
    scope.closest("body").length > 0 &&
    !scope.closest(inactive).length &&
    admissionVisible(html, scope) &&
    hasCurrentEditionMarkers(html, scope.add(scope.parentsUntil("html")), year)
  );
}

function readDatePair(html: CheerioAPI, times: Selection, year: number) {
  if (times.length !== 2 || !admissionVisible(html, times)) return;
  const days = times.toArray().map((node) => {
    const time = html(node);
    const date = time.attr("datetime");
    if (!isCalendarDate(date)) return;
    const [labelYear, month, day] = date.split("-");
    const text = renderedTicketText(time);
    if (
      Number(labelYear) === year &&
      text === [day, month, labelYear].join("/") &&
      (time.attr("aria-label") ?? text).trim() === text &&
      time.attr("aria-labelledby") === undefined &&
      !time.find(inactive).length &&
      admissionVisible(html, time.find("*")) &&
      hasCurrentEditionMarkers(html, time, year)
    )
      return { date, text };
  });
  const [start, end] = days;
  if (start && end && !editionDateProblem(year, start.date, end.date)) return { start, end };
}

function readPinnedPair(html: CheerioAPI, scope: Selection, year: number) {
  if (activeEditionBranch(html, scope, year) && scope.find("time").length === 2)
    return readDatePair(html, scope.children("time"), year);
}

function reviewedHeadlineText(html: CheerioAPI, heading: Selection, prefix: string, year: number) {
  const clean = (value: string) =>
    value.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();
  const visible = copyVisibleDescendants(html, heading);
  visible
    .find("*")
    .filter(
      (_, node) => html(node).is(inactive) || !hasCurrentEditionMarkers(html, html(node), year),
    )
    .remove();
  const title = clean(renderedTicketText(visible));
  const label = clean(prefix);
  if (title.startsWith(label) && /^[\s,:|–—-]/u.test(title.slice(label.length))) return title;
}

function contradictsPrintedInterval(
  title: string,
  year: number,
  startDate: string,
  endDate: string,
) {
  const ranges = title.matchAll(
    /(?<!\d)(\d{1,2})\/(\d{1,2})\/(20\d{2})\s*[-–—]\s*(\d{1,2})\/(\d{1,2})\/(20\d{2})(?!\d)/gu,
  );
  const date = (day: string, month: string, year: string) =>
    [year, month.padStart(2, "0"), day.padStart(2, "0")].join("-");
  for (const [, startDay, startMonth, startYear, endDay, endMonth, endYear] of ranges) {
    const start = date(startDay, startMonth, startYear);
    const end = date(endDay, endMonth, endYear);
    if (!editionDateProblem(year, start, end) && (start !== startDate || end !== endDate))
      return true;
  }
  return false;
}

function readEntryWitnesses(html: CheerioAPI, authority: Authority) {
  const primary = html(authority.datePair.primary);
  const corroborating = html(authority.datePair.corroborating);
  const first = readPinnedPair(html, primary, authority.editionYear);
  const second = readPinnedPair(html, corroborating, authority.editionYear);
  if (!first || !second) return;
  if (
    primary[0] === corroborating[0] ||
    contains(primary[0], corroborating[0]) ||
    contains(corroborating[0], primary[0]) ||
    first.start.date !== second.start.date ||
    first.end.date !== second.end.date
  )
    return;
  const { editorialScope, headingPrefix } = authority.datePair;
  const editorial = html(editorialScope);
  if (
    !activeEditionBranch(html, editorial, authority.editionYear) ||
    !contains(editorial[0], corroborating[0]) ||
    !corroborating.is(headings) ||
    !reviewedHeadlineText(html, corroborating, headingPrefix, authority.editionYear)
  )
    return;
  const competing = editorial.find(`${headings},time`);
  if (
    competing.length > MAX_SCOPED_EVIDENCE_ELEMENTS ||
    competing
      .filter(headings)
      .toArray()
      .some((node) => {
        const heading = html(node);
        if (!activeEditionBranch(html, heading, authority.editionYear)) return false;
        const title = reviewedHeadlineText(html, heading, headingPrefix, authority.editionYear);
        if (!title) return false;
        const times = heading
          .find("time")
          .filter((_, time) => activeEditionBranch(html, html(time), authority.editionYear));
        const pair = readDatePair(html, times, authority.editionYear);
        return (
          (pair && (pair.start.date !== first.start.date || pair.end.date !== first.end.date)) ||
          contradictsPrintedInterval(title, authority.editionYear, first.start.date, first.end.date)
        );
      })
  )
    return;
  return { primary, corroborating, ...first };
}

type Capture = {
  binding: unknown;
  recipe: unknown;
  sha256: string;
  manifest: unknown;
  bodies: readonly unknown[];
  now: string;
  result?: string;
};

/** Compare a mixed candidate against a single exact entry, without authorizing its remaining fields. */
export async function compareSealedProgramEntry(capture: Capture, input: unknown) {
  const authority = authoritySchema.safeParse(input);
  const binding = recipeBinding.safeParse(capture.binding);
  const recipe = recipeProgram.safeParse(capture.recipe);
  if (!authority.success || !binding.success || !recipe.success) return badCapture;
  const { sourceUrl, editionYear, navigation } = authority.data;
  if (
    binding.data.documentPaths.length !== 1 ||
    binding.data.linkedHtml ||
    binding.data.linkedText ||
    binding.data.origin + binding.data.entryPath !== sourceUrl ||
    binding.data.editionYear !== editionYear ||
    URL.parse(navigation.url)?.origin !== binding.data.origin
  )
    return badCapture;
  const sealed = verifySealedProgramCaptures(
    binding.data,
    recipe.data,
    capture.sha256,
    capture.manifest,
    capture.bodies,
    capture.now,
    capture.result,
  );
  if (sealed.status !== "verified") return badCapture;
  const { programOutcome, programResult } = sealed;
  if (programOutcome && (programOutcome.status !== "candidate" || programOutcome.diagnostic))
    return badWitness;
  const guestInput = programCaptureInput(binding.data, sealed.captures);
  const [entry] = guestInput.documents;
  if (!entry || entry.format !== "html") return badCapture;
  const physicalUrl = recipeEntryFetchUrl(binding.data);
  const html = load(entry.body);
  if (!matchesPhysicalDocument(html, physicalUrl)) return badCapture;
  const result = await runnerForBinding(binding.data)(recipe.data.source, guestInput);
  if (result.status !== "parsed" || (programResult && !isDeepStrictEqual(programResult, result)))
    return badWitness;
  const proposed = proposal.safeParse(result.value);
  if (!proposed.success) return badWitness;
  const decoded = readProgramCandidate(proposed.data.candidate, entry, {
    ...authority.data,
    allowedFields: fields,
  });
  if (decoded.status === "blocked") return decoded;
  if (decoded.status !== "decoded") return badWitness;
  const { candidate } = decoded;
  if (decoded.fields.length !== candidate.evidence.length) return badWitness;

  const dates = readEntryWitnesses(html, authority.data);
  if (!dates || candidate.startDate !== dates.start.date || candidate.endDate !== dates.end.date)
    return badWitness;
  const contentHash = sha256Text(entry.body);
  const verifiedEvidence: FieldEvidence[] = [];
  function record(field: FieldEvidence["field"], excerpt: string) {
    verifiedEvidence.push({
      field,
      sourceUrl,
      observedAt: entry.observedAt,
      contentHash,
      excerpt,
      adapter: "recipe-program",
    });
  }
  record("startDate", dates.start.text);
  record("endDate", dates.end.text);
  const navigationRegion = html(navigation.scopeMarker);
  const [navigationScope] = navigationRegion;
  const [corroboratingScope] = dates.corroborating;
  if (
    candidate.ticketsUrl === navigation.url &&
    navigationScope &&
    activeEditionBranch(html, htmlChildren(navigationRegion, navigation.link), editionYear) &&
    navigationScope !== corroboratingScope &&
    !contains(navigationScope, corroboratingScope) &&
    !contains(corroboratingScope, navigationScope)
  ) {
    const link = readVerifiedTicketLink(
      html,
      dates.primary,
      navigation.link,
      navigation,
      physicalUrl,
    );
    if (link) record("ticketsUrl", link);
  }
  const proven = new Set(verifiedEvidence.map(({ field }) => field));
  return {
    status: "compared" as const,
    candidate,
    physicalUrl,
    verifiedEvidence,
    unprovenFields: decoded.fields.filter((field) => !proven.has(field)),
  };
}
