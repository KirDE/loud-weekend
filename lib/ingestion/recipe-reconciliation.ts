import { isDeepStrictEqual } from "node:util";
import { editionDateProblem } from "../domain/edition-dates.ts";
import { recipeObservationBatchSchema } from "./recipe-observations.ts";
import type { RecipeObservation } from "./recipe-observations.ts";

type ReviewReason =
  | "editionUnproven"
  | "datesOutsideEdition"
  | "artistUnresolved"
  | "competingValues"
  | "competingProductScope"
  | "requiredCollectionIncomplete"
  | "rosterReview"
  | "withdrawalReview"
  | "cancellationReview";
type ReviewCase = { reason: ReviewReason; observations: RecipeObservation[] };
type ProductObservation = Extract<RecipeObservation, { kind: "offer" | "productStock" }>;

function isProductObservation(item: RecipeObservation): item is ProductObservation {
  return item.kind === "offer" || item.kind === "productStock";
}

function productKey({ value }: ProductObservation): string {
  return JSON.stringify([value.namespace, value.productId]);
}

function groupKey(item: RecipeObservation): string {
  if (item.kind === "artist" && item.value.identity.status === "resolved") {
    return JSON.stringify([item.kind, item.value.identity.artistId]);
  }
  if (isProductObservation(item)) {
    return JSON.stringify([item.kind, productKey(item)]);
  }
  return item.kind;
}

function agrees(left: RecipeObservation, right: RecipeObservation): boolean {
  if (left.kind === "artist" && right.kind === "artist" && left.assertion !== right.assertion) {
    return false;
  }
  return isDeepStrictEqual(left.value, right.value);
}

function reviewReason(
  item: RecipeObservation,
  requiredCollectionComplete: boolean,
): ReviewReason | undefined {
  if (item.kind === "rosterSnapshot") {
    return requiredCollectionComplete ? "rosterReview" : "requiredCollectionIncomplete";
  }
  if (item.kind === "editionCancellation") return "cancellationReview";
  if (item.kind === "artist" && item.assertion === "withdrawn") return "withdrawalReview";
}

/** Preview only. Supported evidence is not permission to change the catalogue. */
export function reconcileRecipeObservations(input: unknown) {
  const batch = recipeObservationBatchSchema.parse(input);
  const requiredCollectionComplete = batch.steps.every(
    (step) => !step.required || step.outcome === "collected",
  );
  const eligible: RecipeObservation[] = [];
  const products = new Map<string, ProductObservation[]>();
  const supported: RecipeObservation[][] = [];
  const review: ReviewCase[] = [];

  for (const item of batch.observations) {
    const years = item.evidence.observedYears;
    if (!years.length || years.some((year) => year !== batch.context.expectedYear)) {
      review.push({ reason: "editionUnproven", observations: [item] });
      continue;
    }
    if (item.kind === "artist" && item.value.identity.status !== "resolved") {
      review.push({ reason: "artistUnresolved", observations: [item] });
      continue;
    }
    eligible.push(item);
    if (isProductObservation(item)) {
      const key = productKey(item);
      const claims = products.get(key);
      if (claims) claims.push(item);
      else products.set(key, [item]);
    }
  }

  const disputedProducts = new Set<string>();
  for (const [key, claims] of products) {
    if (claims.some(({ value }) => value.scope !== claims[0].value.scope)) {
      disputedProducts.add(key);
      review.push({ reason: "competingProductScope", observations: claims });
    }
  }

  const groups = new Map<string, RecipeObservation[]>();
  for (const item of eligible) {
    if (isProductObservation(item) && disputedProducts.has(productKey(item))) continue;
    const key = groupKey(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }

  for (const observations of groups.values()) {
    const [first, ...others] = observations;
    if (
      observations.some(
        (item) =>
          item.kind === "dates" &&
          editionDateProblem(batch.context.expectedYear, item.value.startDate, item.value.endDate),
      )
    ) {
      review.push({ reason: "datesOutsideEdition", observations });
      continue;
    }
    const reason = others.some((item) => !agrees(first, item))
      ? "competingValues"
      : reviewReason(first, requiredCollectionComplete);
    if (reason) review.push({ reason, observations });
    else supported.push(observations);
  }

  return { batch, requiredCollectionComplete, supported, review };
}

/** Apply only additive preview claims to a copy of the prior roster; never change billing. */
export function previewAnnouncementRoster(
  existingArtistIds: readonly string[],
  result: ReturnType<typeof reconcileRecipeObservations>,
): string[] {
  const known = new Set(existingArtistIds);
  const roster = [...existingArtistIds];
  for (const [claim] of result.supported) {
    if (claim.kind !== "artist" || claim.assertion !== "announced") continue;
    const { identity } = claim.value;
    if (identity.status === "resolved" && !known.has(identity.artistId)) {
      known.add(identity.artistId);
      roster.push(identity.artistId);
    }
  }
  return roster;
}
