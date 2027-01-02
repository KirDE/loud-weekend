import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ProgramAuthority } from "../recipes/program-selection.ts";
import { programCandidateField } from "./candidate-result.ts";
import type { RecipeProgramResult } from "./protocol.ts";
import { repairBlocked } from "./repair-case.ts";

const candidateRecord = z.object({ candidate: z.record(z.string(), z.unknown()) });
type Claim = { field?: unknown; value?: unknown };
type Report = { status?: unknown; claims?: unknown; requiredFields?: unknown };
type StoredVerification = NonNullable<
  Extract<ProgramAuthority, { profile: unknown }>["evidenceAuthority"]["storedVerification"]
>;

/** Refuse an unproven replacement and say what to correct. */
export function replacementUnproven(...observed: Parameters<typeof unprovenDetail>) {
  const detail = unprovenDetail(...observed);
  return { ...repairBlocked("replacementUnproven"), ...(detail && { detail }) };
}

/** The fields that the verification needs. Without roles the other approved fields may stay out. */
function mandatoryFields(
  { completeCandidate, documentRoles }: StoredVerification,
  allowedFields: readonly string[],
  candidate: Record<string, unknown>,
): readonly string[] {
  if (completeCandidate) return completeCandidate.requiredFields;
  if (!documentRoles) return ["startDate", "endDate"];
  // A warning explains why a ticket page proves nothing. Then both ticket fields stay out.
  const warned = Array.isArray(candidate.warnings) && candidate.warnings.length > 0;
  return allowedFields.filter((field) => !(warned && field.startsWith("ticket")));
}

/**
 * Say in fixed words why a parser and its verifier do not prove a page. The text names fields only,
 * never a value of the page.
 */
function unprovenDetail(
  value: unknown,
  verification: RecipeProgramResult | undefined,
  authority: ProgramAuthority,
) {
  const stored =
    "profile" in authority ? authority.evidenceAuthority.storedVerification : undefined;
  if (!stored || !verification) return;
  const candidate = candidateRecord.safeParse(value).data?.candidate;
  if (!candidate) return "The parser returns no candidate object.";
  if (verification.status === "failed") return `The verifier stopped: ${verification.reason}.`;
  const report = (verification.value ?? {}) as Report;
  if (report.status !== "confirmed")
    return "The verifier withholds its confirmation of these pages. Correct the verifier as well.";
  const claims: Claim[] = Array.isArray(report.claims) ? report.claims : [];
  const claimed = (field: string) => claims.filter((claim) => claim?.field === field);
  const fields = programCandidateField.options;
  const required = mandatoryFields(stored, authority.allowedFields, candidate);
  const missing = fields.filter((field) => required.includes(field) && !(field in candidate));
  const unconfirmed = fields.filter((field) => field in candidate && !claimed(field).length);
  const different = fields.filter(
    (field) =>
      field in candidate &&
      claimed(field).some((claim) => !isDeepStrictEqual(claim.value, candidate[field])),
  );
  const sentences = [
    ["The approved scope requires these fields, but the parser returns none", missing],
    ["The verifier does not confirm", unconfirmed],
    ["The verifier reads another value for", different],
    [
      "The verifier has to return requiredFields exactly like this",
      stored.completeCandidate && !isDeepStrictEqual(report.requiredFields, required)
        ? required
        : [],
    ],
  ] as const;
  return (
    sentences
      .filter(([, names]) => names.length)
      .map(([sentence, names]) => `${sentence}: ${names.join(", ")}.`)
      .join(" ") || undefined
  );
}
