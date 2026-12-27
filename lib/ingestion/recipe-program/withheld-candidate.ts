import type { FestivalCandidate } from "../types.ts";

/** Only the reasons are left, so the check asks for a review and publishes nothing. */
export function storedVerificationDiagnostic(candidate: FestivalCandidate) {
  const { festivalSlug, sourceUrl, fetchedAt, schemaVersion } = candidate;
  return {
    status: "diagnostic" as const,
    candidate: {
      schemaVersion,
      festivalSlug,
      sourceUrl,
      fetchedAt,
      evidence: [],
      observedEditionYears: [],
      warnings: [
        ...new Set([...candidate.warnings, "Reviewed source verification withheld facts"]),
      ],
    },
  };
}
