import { isDeepStrictEqual } from "node:util";
import type { CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { z } from "zod";
import { lifecycleProposalSchema } from "../../domain/edition-lifecycle-review.ts";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import type { ProgramCandidateAuthority } from "./candidate-result.ts";
import { programEvidenceLocator } from "./evidence.ts";
import type { RecipeProgramDocument, RecipeProgramObject } from "./protocol.ts";

const { announcedReturnYear, alternativeEvent, excerpt } = lifecycleProposalSchema.shape;
const witness = z.strictObject({
  announcedReturnYear,
  alternativeEvent,
  /** Further sentences of the announcement. Together with the notice they form the stored excerpt. */
  mentions: z.array(z.strictObject({ selector: programEvidenceLocator, text: excerpt })).max(4),
});
const program = z.record(z.string(), z.unknown());
export type PauseWitness = z.infer<typeof witness>;

/** Take the pause that both stored programs read out of their ordinary notice reports. */
export function readPauseReports(value: unknown, verified: RecipeProgramObject) {
  const parsed = program.safeParse(value);
  if (!parsed.success) return;
  const { pause: claimed, ...candidate } = parsed.data;
  const { pause: confirmed, ...report } = verified;
  if (claimed === undefined && confirmed === undefined) return { candidate, report };
  const proof = witness.safeParse(confirmed);
  if (!proof.success) return;
  const { mentions: _mentions, ...facts } = proof.data;
  return isDeepStrictEqual(claimed, facts) ? { candidate, report, pause: proof.data } : undefined;
}

const namedYears = (text: string) => (text.match(/\b20\d{2}\b/g) ?? []).map(Number);

/** Years in the visible text of the page's main part, except in the quoted text of the located sentences. */
function yearsElsewhere(html: CheerioAPI, located: ReturnType<CheerioAPI>, unquoted: string) {
  const read = new Set<AnyNode>(located.toArray());
  const years = new Set<number>();
  // A quote leaves this markup out, so it is other text of the page even inside a sentence.
  const pending: AnyNode[] = [
    ...located.closest("main").toArray(),
    ...located.find(unquoted).toArray(),
  ];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (read.has(node)) continue;
    read.add(node);
    if (node.type === "text") for (const year of namedYears(node.data)) years.add(year);
    if (!("children" in node) || !admissionVisible(html, html(node))) continue;
    for (const child of node.children) pending.push(child);
  }
  return years;
}

const announcement = (notice: string, { mentions }: PauseWitness) =>
  [notice, ...mentions.map(({ text }) => text)].join(" | ");

/**
 * A pause is clear if no other visible text of the page speaks about the edition,
 * and if the announced return is the only later year.
 */
export function announcesOnlyPause(
  html: CheerioAPI,
  located: ReturnType<CheerioAPI>,
  { edition, editionYear }: { edition: { text: string }; editionYear: number },
  pause: PauseWitness,
  unquoted: string,
) {
  const elsewhere = yearsElsewhere(html, located, unquoted);
  const announced = namedYears(announcement(edition.text, pause));
  const { announcedReturnYear: back } = pause;
  return (
    !elsewhere.has(editionYear) &&
    (back === null || announced.includes(back)) &&
    [...announced, ...elsewhere].every((year) => year <= editionYear || year === back)
  );
}

/** The approved source and its capture supply the identity, address and time of the proposal. */
export function pauseProposal(
  { festivalSlug, editionYear }: ProgramCandidateAuthority,
  { url: sourceUrl, observedAt }: RecipeProgramDocument,
  notice: string,
  pause: PauseWitness,
) {
  const { mentions: _mentions, ...facts } = pause;
  return lifecycleProposalSchema.safeParse({
    festivalSlug,
    editionYear,
    lifecycle: "hiatus",
    ...facts,
    sourceUrl,
    observedAt,
    excerpt: announcement(notice, pause),
  }).data;
}
