import { organizerObservation } from "../../catalog/edition-organizer.ts";
import type { reconcileSealedRecipeReview } from "./review-observations.ts";
import type { diagnoseRecipeReplay } from "./replay.ts";

type Preview = ReturnType<typeof diagnoseRecipeReplay>;
type OrganizerProof = NonNullable<Preview["observations"]["organizerName"]>;

export function organizerIntervalBlocker(
  proof: OrganizerProof,
  sourceUrl: string,
  startDate: string | null,
  endDate: string | null,
) {
  if (proof.evidence.url !== sourceUrl) return "organizerPageMismatch";
  if (!proof.interval) return "recipeEditionDatesUnproven";
  if (proof.interval.startDate !== startDate || proof.interval.endDate !== endDate)
    return "recipeEditionDatesMismatch";
  return null;
}

/** Plan a sealed organizer approval without authorizing or applying it. */
export function planOrganizerReview(input: {
  preview: Preview;
  observationPreview: ReturnType<typeof reconcileSealedRecipeReview>;
  sourceId: string;
  editionId: string;
  festivalSlug: string;
  editionYear: number;
  sourceUrl: string;
  startDate: string | null;
  endDate: string | null;
  name: string;
  requireObservedInterval?: boolean;
}) {
  const {
    preview,
    observationPreview,
    sourceId,
    editionId,
    festivalSlug,
    editionYear,
    sourceUrl,
    startDate,
    endDate,
    name,
    requireObservedInterval,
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
    !proof ||
    (requireObservedInterval && !observationPreview.requiredCollectionComplete)
  ) {
    return { status: "blocked" as const, reason: "unsupportedClaims" as const };
  }
  const [claim] = claims;
  if (claim.value.name !== name || proof.value !== name)
    return { status: "blocked" as const, reason: "intentMismatch" as const };

  if (requireObservedInterval || proof.interval) {
    const reason = organizerIntervalBlocker(proof, sourceUrl, startDate, endDate);
    if (reason) return { status: "blocked" as const, reason };
  }

  const organizer = organizerObservation.safeParse({
    sourceId: sourceId,
    editionId: editionId,
    festivalSlug,
    editionYear: editionYear,
    startDate: proof.interval?.startDate ?? startDate,
    endDate: proof.interval?.endDate ?? endDate,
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
