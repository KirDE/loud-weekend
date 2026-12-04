import { organizerObservation } from "../edition-organizer-collector.ts";
import type { reconcileSealedRecipeReview } from "./review-observations.ts";
import type { diagnoseRecipeReplay } from "./replay.ts";

/** Plan a sealed organizer approval without authorizing or applying it. */
export function planOrganizerReview(input: {
  preview: ReturnType<typeof diagnoseRecipeReplay>;
  observationPreview: ReturnType<typeof reconcileSealedRecipeReview>;
  sourceId: string;
  editionId: string;
  festivalSlug: string;
  editionYear: number;
  startDate: string | null;
  endDate: string | null;
  name: string;
}) {
  const {
    preview,
    observationPreview,
    sourceId,
    editionId,
    festivalSlug,
    editionYear,
    startDate,
    endDate,
    name,
  } = input;
  const { supported, review } = observationPreview;
  const proof = preview.observations.organizerName;
  const [claims] = supported;
  // Do not terminally approve a candidate when doing so would discard unresolved claims.
  if (
    review.length ||
    supported.length !== 1 ||
    claims.length !== 1 ||
    claims[0].kind !== "organizer" ||
    !proof
  ) {
    return { status: "blocked" as const, reason: "unsupportedClaims" as const };
  }
  const [claim] = claims;
  if (claim.value.name !== name || proof.value !== name)
    return { status: "blocked" as const, reason: "intentMismatch" as const };

  const organizer = organizerObservation.safeParse({
    sourceId: sourceId,
    editionId: editionId,
    festivalSlug,
    editionYear: editionYear,
    startDate: startDate,
    endDate: endDate,
    name: name,
    observedAt: proof.evidence.observedAt,
    sourceUrl: proof.evidence.url,
    contentHash: proof.evidence.documentSha256,
    excerpt: name,
  });
  if (!organizer.success || organizer.data.name !== name)
    return { status: "blocked" as const, reason: "invalidOrganizer" as const };

  return { status: "planned" as const, organizer: organizer.data, location: claim.evidence };
}
