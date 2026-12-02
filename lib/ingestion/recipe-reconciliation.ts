import { isDeepStrictEqual } from "node:util";
import { editionDateProblem } from "../domain/edition-dates.ts";
import { recipeObservationBatchSchema, recipeTimeZoneIdentity } from "./recipe-observations.ts";
import type { RecipeObservation, RecipeObservationBatch } from "./recipe-observations.ts";

type ReviewReason =
  | "editionUnproven"
  | "competingEditionProof"
  | "datesOutsideEdition"
  | "artistUnresolved"
  | "competingArtistIdentity"
  | "competingValues"
  | "competingProductScope"
  | "requiredCollectionIncomplete"
  | "rosterReview"
  | "withdrawalReview"
  | "cancellationReview";
type ReviewCase = { reason: ReviewReason; observations: RecipeObservation[] };
type ArtistObservation = Extract<RecipeObservation, { kind: "artist" }>;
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
  if (isDeepStrictEqual(left.value, right.value)) return true;
  if (
    left.kind === "venue" &&
    right.kind === "venue" &&
    left.value.coordinates &&
    right.value.coordinates
  ) {
    return (
      left.value.name === right.value.name &&
      left.value.address === right.value.address &&
      left.value.coordinates.latitude === right.value.coordinates.latitude &&
      left.value.coordinates.longitude === right.value.coordinates.longitude
    );
  }
  if (left.kind !== "dates" || right.kind !== "dates") return false;
  const { startDate, endDate, timeZone } = left.value;
  if (startDate !== right.value.startDate || endDate !== right.value.endDate) return false;
  const leftZone = recipeTimeZoneIdentity(timeZone);
  return leftZone !== undefined && leftZone === recipeTimeZoneIdentity(right.value.timeZone);
}

type OfferObservation = Extract<RecipeObservation, { kind: "offer" }>;

function saleInstant(timestamp: string): string | undefined {
  const fraction = timestamp.match(/\.(\d+)(?=Z|[+-])/)?.[0] ?? "";
  const wholeSecond = Date.parse(fraction ? timestamp.replace(fraction, "") : timestamp);
  if (!Number.isFinite(wholeSecond)) return undefined;
  // Date alone loses precision beyond milliseconds. Strip only insignificant zeros.
  return `${wholeSecond}:${fraction.slice(1).replace(/0+$/, "")}`;
}

function offersAgree(observations: OfferObservation[]): boolean {
  const prices = observations.flatMap(({ value }) => (value.price ? [value.price] : []));
  const instants = observations.flatMap(({ value }) =>
    value.onSaleAt ? [saleInstant(value.onSaleAt)] : [],
  );
  // Keep disjoint facts in review, even if a third observation asserts both facts.
  return (
    (prices.length === observations.length || instants.length === observations.length) &&
    prices.every(
      ({ amountMinor, currency }) =>
        amountMinor === prices[0].amountMinor && currency === prices[0].currency,
    ) &&
    instants.every((instant) => instant !== undefined && instant === instants[0])
  );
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

function findCompetingEditionProof(batch: RecipeObservationBatch): RecipeObservation[][] {
  const captureIds = new Map(
    batch.steps.flatMap((step) =>
      step.outcome === "collected" ? [[step.stepId, step.capture.captureId] as const] : [],
    ),
  );
  const proofs = new Map<string, { observations: RecipeObservation[]; yearSets: Set<string> }>();
  for (const item of batch.observations) {
    const { stepId, section, editionLocation, observedYears } = item.evidence;
    const key = JSON.stringify([captureIds.get(stepId), section, editionLocation]);
    const proof = proofs.get(key) ?? { observations: [], yearSets: new Set<string>() };
    proof.observations.push(item);
    if (observedYears.length) {
      proof.yearSets.add([...new Set(observedYears)].sort((a, b) => a - b).join(","));
    }
    proofs.set(key, proof);
  }
  return [...proofs.values()]
    .filter(({ yearSets }) => yearSets.size > 1)
    .map(({ observations }) => observations);
}

function findCompetingArtistIdentities(eligible: RecipeObservation[]): ArtistObservation[][] {
  const artists = eligible.filter((item): item is ArtistObservation => item.kind === "artist");
  const billings = new Map<string, ArtistObservation[]>();
  const resolvedIds = new Map<string, ArtistObservation[]>();
  for (const item of artists) {
    // This key detects conflicting claims about a billing, never assigns an identity.
    const key = item.value.billingText.toLowerCase().normalize("NFC").replace(/\s+/gu, " ");
    const claims = billings.get(key);
    if (claims) claims.push(item);
    else billings.set(key, [item]);

    const { identity } = item.value;
    if (identity.status === "resolved") {
      const resolved = resolvedIds.get(identity.artistId);
      if (resolved) resolved.push(item);
      else resolvedIds.set(identity.artistId, [item]);
    }
  }

  const disputedBillings = new Map<ArtistObservation, ArtistObservation[]>();
  for (const claims of billings.values()) {
    const ids = claims.flatMap(({ value: { identity } }) =>
      identity.status === "resolved" ? [identity.artistId] : [],
    );
    if (ids.length > 0 && (ids.length !== claims.length || new Set(ids).size > 1)) {
      for (const claim of claims) disputedBillings.set(claim, claims);
    }
  }

  // Follow confirmed identities across aliases, but never treat ambiguous candidate IDs as links.
  const visitedGroups = new Set<ArtistObservation[]>();
  const caseByClaim = new Map<ArtistObservation, ArtistObservation[]>();
  const cases: ArtistObservation[][] = [];
  for (const seed of disputedBillings.keys()) {
    if (caseByClaim.has(seed)) continue;
    const reviewCase: ArtistObservation[] = [];
    cases.push(reviewCase);
    const pending = [seed];
    for (let claim = pending.pop(); claim; claim = pending.pop()) {
      if (caseByClaim.has(claim)) continue;
      caseByClaim.set(claim, reviewCase);
      const { identity } = claim.value;
      const canonical =
        identity.status === "resolved" ? resolvedIds.get(identity.artistId) : undefined;
      for (const group of [disputedBillings.get(claim), canonical]) {
        if (!group || visitedGroups.has(group)) continue;
        visitedGroups.add(group);
        for (const linked of group) pending.push(linked);
      }
    }
  }
  for (const claim of artists) caseByClaim.get(claim)?.push(claim);
  return cases;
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
  const disputedProof = findCompetingEditionProof(batch);
  const disputedObservations = new Set(disputedProof.flat());
  const review: ReviewCase[] = disputedProof.map((observations) => ({
    reason: "competingEditionProof",
    observations,
  }));

  for (const item of batch.observations) {
    if (disputedObservations.has(item)) continue;
    const years = item.evidence.observedYears;
    if (!years.length || years.some((year) => year !== batch.context.expectedYear)) {
      review.push({ reason: "editionUnproven", observations: [item] });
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

  const competingArtists = findCompetingArtistIdentities(eligible);
  const disputedArtists = new Set<RecipeObservation>(competingArtists.flat());
  for (const observations of competingArtists) {
    review.push({ reason: "competingArtistIdentity", observations });
  }

  const groups = new Map<string, RecipeObservation[]>();
  for (const item of eligible) {
    if (disputedArtists.has(item)) continue;
    if (item.kind === "artist" && item.value.identity.status !== "resolved") {
      review.push({ reason: "artistUnresolved", observations: [item] });
      continue;
    }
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
    const offers = observations.filter((item) => item.kind === "offer");
    const competing = offers.length
      ? !offersAgree(offers)
      : others.some((item) => !agrees(first, item));
    const reason = competing ? "competingValues" : reviewReason(first, requiredCollectionComplete);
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
