import type { FestivalCandidate, FieldEvidence } from "../../lib/ingestion/types.ts";

/** A candidate as a sandboxed program proposes it, with one unverified evidence item per fact. */
export function proposedCandidate(
  source: { festivalSlug: string; editionYear: number; url: string },
  fetchedAt: string,
  facts: Partial<FestivalCandidate>,
): FestivalCandidate {
  const fields = Object.keys(facts).filter(
    (key) =>
      facts[key as keyof FestivalCandidate] !== undefined &&
      !["warnings", "observedEditionYears", "artistListMode", "lineupScope"].includes(key),
  ) as FieldEvidence["field"][];
  return {
    schemaVersion: 1,
    festivalSlug: source.festivalSlug,
    sourceUrl: source.url,
    fetchedAt,
    warnings: [],
    observedEditionYears: [source.editionYear],
    fieldEditionYears: Object.fromEntries(fields.map((field) => [field, [source.editionYear]])),
    evidence: fields.map((field) => ({
      field,
      sourceUrl: source.url,
      observedAt: fetchedAt,
      excerpt: String(facts[field]),
    })),
    ...facts,
  };
}
