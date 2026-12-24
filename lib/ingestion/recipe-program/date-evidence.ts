import { z } from "zod";
import { captureIdentity, programPage, captureTimestamp, sha256Text } from "../recipes/capture.ts";
import {
  closedDateStatementFormats,
  readDateRangeEvidence,
} from "../recipes/date-range-evidence.ts";
import { loadPage } from "../recipes/page-branches.ts";
import type { FestivalCandidate } from "../types.ts";
import { programEvidenceLocator } from "./evidence.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

export type ProgramDateAuthority = {
  sourceUrl: string;
  festivalSlug: string;
  editionYear: number;
  allowedFields: readonly string[];
  requireCanonical?: true;
};

const dateFields = ["startDate", "endDate"] as const;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const editionYear = z.int().min(2000).max(2100);
const url = captureIdentity.shape.url;
const fieldEvidence = z.strictObject({
  field: z.enum(dateFields),
  sourceUrl: url,
  observedAt: captureTimestamp,
  excerpt: z.string().max(500).optional(),
});
const candidate = z.strictObject({
  schemaVersion: z.literal(1),
  festivalSlug: z.string().min(1).max(100),
  sourceUrl: url,
  fetchedAt: captureTimestamp,
  warnings: z.tuple([]),
  evidence: z.array(fieldEvidence).length(dateFields.length),
  observedEditionYears: z.tuple([editionYear]),
  fieldEditionYears: z
    .strictObject({
      startDate: z.tuple([editionYear]),
      endDate: z.tuple([editionYear]),
    })
    .optional(),
  startDate: date,
  endDate: date,
}) satisfies z.ZodType<FestivalCandidate>;

const statement = z.strictObject({
  format: z.enum(closedDateStatementFormats),
  template: z
    .string()
    .max(1_200)
    .regex(/^[^\p{Cc}]+$/u)
    .refine((value) => {
      const placeholders = value.match(/\{year\}|\{range\}|[{}]/g);
      return (
        placeholders?.length === 2 &&
        placeholders.includes("{year}") &&
        placeholders.includes("{range}") &&
        Boolean(value.split(/\{year\}|\{range\}/)[1]) &&
        value === value.trim()
      );
    }),
  statement: z.string().min(1).max(1_200),
});
const visible = statement.extend({
  kind: z.literal("visible"),
  selector: programEvidenceLocator,
  scope: z
    .strictObject({
      selector: programEvidenceLocator,
      label: z
        .strictObject({ selector: programEvidenceLocator, text: z.string().min(1).max(200) })
        .optional(),
    })
    .optional(),
});
const title = statement.extend({
  kind: z.literal("title"),
  selector: z.literal("head > title").optional(),
});
const corroboration = z.discriminatedUnion("kind", [visible, title]);
const dateEvidence = z.strictObject({
  candidate,
  sourceProof: z.strictObject({
    document: z.literal("entry"),
    interval: z.strictObject({
      startDate: date,
      endDate: date,
      witnesses: z
        .tuple([visible, corroboration])
        .rest(corroboration)
        .refine((witnesses) => witnesses.length <= 3),
    }),
  }),
});

export const programDateFailureReason = z.enum([
  "programCandidateOutOfScope",
  "programCaptureMismatch",
  "programDateIntervalUnproven",
]);

export function programDateInterval(value: unknown) {
  const parsed = dateEvidence.safeParse(value);
  if (!parsed.success) return null;
  const { candidate: claim, sourceProof } = parsed.data;
  const { startDate, endDate, witnesses } = sourceProof.interval;
  if (claim.startDate !== startDate || claim.endDate !== endDate) return null;
  return { startDate, endDate, primaryStatement: witnesses[0].statement };
}

const blocked = (reason: z.infer<typeof programDateFailureReason>) => ({
  status: "blocked" as const,
  reason,
});

function witnessRule({ statement: _claimed, ...rule }: z.infer<typeof visible | typeof title>) {
  return rule;
}

/** Project only date evidence re-read from the exact entry document under the selected authority. */
export function verifyProgramDateEvidence(
  output: unknown,
  document: RecipeProgramDocument,
  authority: ProgramDateAuthority,
) {
  const parsed = dateEvidence.safeParse(output);
  if (
    !parsed.success ||
    authority.allowedFields.length !== dateFields.length ||
    !dateFields.every((field) => authority.allowedFields.includes(field))
  )
    return blocked("programCandidateOutOfScope");

  const { candidate: claim, sourceProof } = parsed.data;
  const source = URL.parse(authority.sourceUrl);
  const { stepId, ...capture } = document;
  const { url, observedAt, body } = capture;
  const { editionYear: year } = authority;
  if (
    source?.protocol !== "https:" ||
    source.origin + source.pathname !== authority.sourceUrl ||
    stepId !== sourceProof.document ||
    capture.format !== "html" ||
    !programPage.safeParse(capture).success ||
    url !== authority.sourceUrl ||
    claim.sourceUrl !== url ||
    claim.fetchedAt !== observedAt ||
    claim.festivalSlug !== authority.festivalSlug ||
    claim.observedEditionYears[0] !== year ||
    (claim.fieldEditionYears &&
      dateFields.some((field) => claim.fieldEditionYears?.[field][0] !== year)) ||
    new Set(claim.evidence.map(({ field }) => field)).size !== dateFields.length ||
    claim.evidence.some((item) => item.sourceUrl !== url || item.observedAt !== observedAt)
  )
    return blocked("programCaptureMismatch");

  const html = loadPage(body);
  const canonical = html('link[rel~="canonical" i]');
  if (
    html("base[href]").length ||
    ((authority.requireCanonical || canonical.length > 0) &&
      (canonical.length !== 1 || !canonical.parent().is("head") || canonical.attr("href") !== url))
  )
    return blocked("programCaptureMismatch");

  const { interval } = sourceProof;
  const [primary, ...supporting] = interval.witnesses;
  const corroboration = supporting.map(witnessRule);
  const proof = readDateRangeEvidence(html, primary.selector, {
    primary: witnessRule(primary),
    corroboration,
  });
  if (
    !proof ||
    proof.range.year !== year ||
    proof.range.startDate !== interval.startDate ||
    proof.range.endDate !== interval.endDate ||
    claim.startDate !== proof.range.startDate ||
    claim.endDate !== proof.range.endDate ||
    proof.witnesses.some(
      (witness, index) => witness.statement !== interval.witnesses[index].statement,
    )
  )
    return blocked("programDateIntervalUnproven");

  const { startDate, endDate } = proof.range;
  return {
    status: "verified" as const,
    witnesses: proof.witnesses,
    observation: {
      stepId,
      documentSha256: sha256Text(body),
      url,
      observedAt,
      startDate,
      endDate,
      primaryStatement: proof.witnesses[0].statement,
    },
  };
}
