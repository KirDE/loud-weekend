import { z } from "zod";
import { editionDateProblem } from "../../domain/edition-dates.ts";
import { candidateFactsShape } from "../candidate-facts.ts";
import type { EditionFactKind } from "../edition-facts.ts";
import { captureTimestamp } from "../recipes/capture.ts";
import { MAX_DOCUMENT_URL_LENGTH } from "../recipes/schema.ts";
import { INGESTION_SCHEMA_VERSION, type FestivalCandidate } from "../types.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

export const programCandidateField = z.enum([
  "startDate",
  "endDate",
  "city",
  "status",
  "ticketStatus",
  "ticketsUrl",
  "headliners",
  "lineup",
] as const satisfies readonly (keyof typeof candidateFactsShape)[]);
type CandidateField = z.infer<typeof programCandidateField>;

export function undatedAnnouncementFields(fields: readonly string[]) {
  return (
    fields.includes("lineup") &&
    fields.includes("status") &&
    fields.length === (fields.includes("ticketsUrl") ? 3 : 2)
  );
}

const url = z.string().max(MAX_DOCUMENT_URL_LENGTH);
const editionYears = z.array(z.int().min(2000).max(2099)).max(8);
const fieldEvidence = z.strictObject({
  field: programCandidateField,
  sourceUrl: url,
  observedAt: captureTimestamp,
  excerpt: z.string().max(2000).optional(),
  contentHash: z.hash("sha256").optional(),
  adapter: z.string().max(120).optional(),
});
const candidateResult = z.strictObject({
  ...candidateFactsShape,
  schemaVersion: z.literal(INGESTION_SCHEMA_VERSION),
  festivalSlug: z.string().min(1).max(100),
  sourceUrl: url,
  fetchedAt: captureTimestamp,
  evidence: z.array(fieldEvidence).max(80),
  warnings: z.array(z.string().max(2000)).max(80),
  observedEditionYears: editionYears,
  fieldEditionYears: z.partialRecord(programCandidateField, editionYears).optional(),
  artistListMode: z.literal("additive").optional(),
  lineupScope: z.literal("announcement").optional(),
}) satisfies z.ZodType<FestivalCandidate>;

export type ProgramCandidateAuthority = {
  sourceUrl: string;
  festivalSlug: string;
  editionYear: number;
  allowedFields: readonly (CandidateField | EditionFactKind)[];
};

function isPublicationUrl(value: string) {
  const target = URL.parse(value);
  return target?.protocol === "https:" && !target.username && !target.password;
}

/** Decode the existing candidate format against the exact captured input and registered write scope. */
export function readProgramCandidate(
  value: unknown,
  document: Pick<RecipeProgramDocument, "url" | "observedAt">,
  authority: ProgramCandidateAuthority,
  matchesEvidence?: (item: z.infer<typeof fieldEvidence>) => boolean,
) {
  const parsed = candidateResult.safeParse(value);
  if (!parsed.success)
    return { status: "blocked" as const, reason: "programCandidateOutOfScope" as const };
  const candidate = parsed.data;
  const { allowedFields, sourceUrl, festivalSlug, editionYear } = authority;
  const fields = programCandidateField.options.filter((field) => candidate[field] !== undefined);
  const scope = new Set(allowedFields);
  const evidencedFields = new Set(candidate.evidence.map(({ field }) => field));
  if (
    fields.some((field) => !scope.has(field) || !evidencedFields.has(field)) ||
    [...evidencedFields].some((field) => candidate[field] === undefined) ||
    programCandidateField.options.some(
      (field) => candidate.fieldEditionYears?.[field] && !evidencedFields.has(field),
    ) ||
    editionDateProblem(editionYear, candidate.startDate, candidate.endDate) ||
    (candidate.ticketsUrl !== undefined && !isPublicationUrl(candidate.ticketsUrl))
  )
    return { status: "blocked" as const, reason: "programCandidateOutOfScope" as const };

  if (
    document.url !== sourceUrl ||
    document.url !== candidate.sourceUrl ||
    document.observedAt !== candidate.fetchedAt ||
    candidate.festivalSlug !== festivalSlug ||
    candidate.evidence.some((item) =>
      matchesEvidence
        ? !matchesEvidence(item)
        : item.sourceUrl !== document.url || item.observedAt !== document.observedAt,
    )
  )
    return { status: "blocked" as const, reason: "programCaptureMismatch" as const };

  // Retain genuine legacy diagnostics without treating them as edition authority.
  if (!fields.length) {
    if (scope.size === 0) {
      if (
        candidate.observedEditionYears.length ||
        candidate.fieldEditionYears ||
        candidate.artistListMode ||
        candidate.lineupScope
      )
        return { status: "blocked" as const, reason: "programCandidateOutOfScope" as const };
      if (!candidate.warnings.length) return { status: "decoded" as const, candidate, fields };
    }
    return candidate.warnings.length
      ? { status: "diagnostic" as const, candidate }
      : { status: "blocked" as const, reason: "programCandidateOutOfScope" as const };
  }

  if (
    candidate.observedEditionYears.length === 0 ||
    candidate.observedEditionYears.some((year) => year !== editionYear) ||
    Object.values(candidate.fieldEditionYears ?? {}).some(
      (years) => !years.length || years.some((year) => year !== editionYear),
    )
  )
    return { status: "blocked" as const, reason: "programCaptureMismatch" as const };

  return { status: "decoded" as const, candidate, fields };
}
