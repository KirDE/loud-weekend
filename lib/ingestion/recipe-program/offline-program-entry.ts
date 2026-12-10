import { isDeepStrictEqual } from "node:util";
import { contains, load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import { editionDateProblem, isCalendarDate } from "../../domain/edition-dates.ts";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import { captureIdentity, sha256Text } from "../recipes/capture.ts";
import { programCaptureInput } from "../recipes/program-captures.ts";
import { recipeBinding, recipeEntryFetchUrl, recipeProgram } from "../recipes/schema.ts";
import { verifySealedProgramCaptures } from "../recipes/sealed-replay.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import type { FieldEvidence } from "../types.ts";
import { hasCurrentEditionMarkers } from "./candidate-edition-witness.ts";
import { readVerifiedTicketLink, ticketLinkAuthority } from "./candidate-evidence.ts";
import { readProgramCandidate } from "./candidate-result.ts";
import { programEvidenceLocator } from "./evidence.ts";
import { runRecipeProgram } from "./runner.ts";

const fields = ["startDate", "endDate", "status", "ticketStatus", "ticketsUrl"] as const;
const proposal = z.strictObject({ candidate: z.unknown() });
const authoritySchema = z.strictObject({
  sourceUrl: captureIdentity.shape.url,
  festivalSlug: z.string().min(1).max(100),
  editionYear: z.int().min(2000).max(2099),
  datePair: z.strictObject({
    primary: programEvidenceLocator,
    corroborating: programEvidenceLocator,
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

function readPair(html: CheerioAPI, scope: Selection, year: number) {
  if (
    scope.length !== 1 ||
    !scope.closest("body").length ||
    !hasCurrentEditionMarkers(html, scope.add(scope.parentsUntil("html")), year)
  )
    return;
  const times = scope.children("time");
  if (times.length !== 2 || scope.find("time").length !== 2 || !admissionVisible(html, times))
    return;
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
      admissionVisible(html, time.find("*")) &&
      hasCurrentEditionMarkers(html, time, year)
    )
      return { date, text };
  });
  const [start, end] = days;
  if (start && end && !editionDateProblem(year, start.date, end.date)) return { start, end };
}

function readEntryWitnesses(html: CheerioAPI, authority: Authority) {
  const primary = html(authority.datePair.primary);
  const corroborating = html(authority.datePair.corroborating);
  const first = readPair(html, primary, authority.editionYear);
  const second = readPair(html, corroborating, authority.editionYear);
  if (!first || !second) return;
  if (
    primary[0] === corroborating[0] ||
    contains(primary[0], corroborating[0]) ||
    contains(corroborating[0], primary[0]) ||
    first.start.date !== second.start.date ||
    first.end.date !== second.end.date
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
  const result = await runRecipeProgram(recipe.data.source, guestInput);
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
  const [navigationScope] = html(navigation.scopeMarker);
  const [corroboratingScope] = dates.corroborating;
  if (
    candidate.ticketsUrl === navigation.url &&
    navigationScope &&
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
