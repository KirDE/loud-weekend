import { createHash } from "node:crypto";
import type { CampingObservation } from "../catalog/camping-import.ts";
import { INGESTION_SCHEMA_VERSION, type FestivalCandidate, type IngestionResult } from "./types.ts";

export const CAMPING_ADAPTER = "camping-guidance-v1";

export function currentCampingEvidence(observedAt: string, now: Date) {
  const age = now.getTime() - Date.parse(observedAt);
  return age >= 0 && age <= 86_400_000;
}

export function campingCandidate(
  camping: CampingObservation,
  html: string,
  fetchedAt: string,
): FestivalCandidate {
  const { festivalSlug, sourceUrl, editionYear } = camping;
  return {
    schemaVersion: INGESTION_SCHEMA_VERSION,
    festivalSlug,
    sourceUrl,
    fetchedAt,
    camping,
    warnings: [],
    observedEditionYears: [editionYear],
    evidence: [
      {
        field: "camping",
        sourceUrl,
        observedAt: fetchedAt,
        contentHash: createHash("sha256").update(html).digest("hex"),
        excerpt: "Organizer camping guidance",
        adapter: CAMPING_ADAPTER,
      },
    ],
  };
}

export function campingReview(candidate: FestivalCandidate): IngestionResult {
  const { schemaVersion, festivalSlug, sourceUrl, fetchedAt } = candidate;
  return {
    schemaVersion,
    festivalSlug,
    sourceUrl,
    fetchedAt,
    candidate,
    changes: [],
    publishable: false,
    reviewReasons: ["Festival camping requires protected importer review"],
  };
}
