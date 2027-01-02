import { isDeepStrictEqual } from "node:util";
import type { ProgramAuthority } from "../recipes/program-selection.ts";
import { programCandidateField } from "./candidate-result.ts";
import type { RecipeProgramResult } from "./protocol.ts";
import { repairBlocked } from "./repair-case.ts";

type Claim = { field?: unknown; value?: unknown };
type Report = { status?: unknown; claims?: unknown };

/** Refuse an unproven replacement and say what to correct. */
export function replacementUnproven(...observed: Parameters<typeof unprovenDetail>) {
  const detail = unprovenDetail(...observed);
  return { ...repairBlocked("replacementUnproven"), ...(detail && { detail }) };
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
  const candidate = (value as { candidate?: Record<string, unknown> } | null)?.candidate;
  if (!stored || !verification || !candidate) return;
  if (verification.status === "failed") return `The verifier stopped: ${verification.reason}.`;
  const report = (verification.value ?? {}) as Report;
  if (report.status !== "confirmed")
    return "The verifier withholds its confirmation of these pages. Correct the verifier as well.";
  const claims: Claim[] = Array.isArray(report.claims) ? report.claims : [];
  const claimed = (field: string) => claims.filter((claim) => claim?.field === field);
  const fields = programCandidateField.options;
  const required: readonly string[] =
    stored.completeCandidate?.requiredFields ?? authority.allowedFields;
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
  ] as const;
  return (
    sentences
      .filter(([, names]) => names.length)
      .map(([sentence, names]) => `${sentence}: ${names.join(", ")}.`)
      .join(" ") || undefined
  );
}
