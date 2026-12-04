import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { artistAliasIndex } from "../../catalog/artist-aliases.ts";
import { migrationDigest } from "../recipe-migration-parity.ts";
import { planHeadlinerAdditions } from "./review-headliner-additions.ts";
import { lockLinkedRecipeIdentities } from "./review-identities.ts";
import type { LineupPlanningBaseline, LineupPlanningIdentity } from "./review-lineup-plan.ts";
import type { diagnoseRecipeReplay } from "./replay.ts";
import { lineupApprovalIntent } from "./review-receipt.ts";
import { lockCompletedRecipeCandidate } from "./review-preflight.ts";

const blocked = <T extends string>(reason: T) => ({ status: "blocked" as const, reason });

/**
 * Bind headliner evidence for a completed pending candidate under the ordinary application fence.
 * This is a read-side plan, not an identity decision or a permission to call a writer.
 */
export async function lockRecipeHeadlinerEvidence(
  tx: Prisma.TransactionClient,
  request: Parameters<typeof lockCompletedRecipeCandidate>[1],
  submittedIntent?: unknown,
) {
  const match = await lockCompletedRecipeCandidate(tx, request);
  if (match.status !== "applicationMatch") return match;
  const { candidateId, captureId, manifestSha256, attempt, baseline, preview } = match;
  const { headliners, lineup } = preview.observations;
  if (
    !headliners ||
    !headliners.items.length ||
    headliners.editionProof.observedYear !== baseline.year
  )
    return blocked("headlinerEvidenceUnproven");
  const step = preview.steps.find(({ stepId }) => stepId === headliners.evidence.stepId);
  if (
    !step?.required ||
    step.outcome !== "collected" ||
    !isDeepStrictEqual(step.evidence, headliners.evidence)
  )
    return blocked("headlinerEvidenceUnproven");

  // Application preflight locks this edition; finality is not part of old claim baselines.
  const finality = await tx.festivalEdition.findUniqueOrThrow({
    where: { id: baseline.editionId },
    select: { finalLineupFingerprint: true },
  });
  const proof = { headliners, discovery: step.discovery ?? null, ordinaryLineup: lineup ?? null };
  const intent = {
    action: "recipe.review-headliner-evidence.v1" as const,
    candidateId,
    captureId,
    manifestSha256,
    sourceId: attempt.sourceId,
    pinId: attempt.id,
    editionId: baseline.editionId,
    editionYear: baseline.year,
    baselineSha256: migrationDigest({ baseline, finality }),
    evidenceSha256: migrationDigest(proof),
  };
  if (submittedIntent !== undefined && !isDeepStrictEqual(intent, submittedIntent))
    return blocked("intentMismatch");
  return {
    status: "planned" as const,
    intent,
    proof,
    checkedAt: match.checkedAt,
    festivalSlug: match.festivalSlug,
    roster: { ...baseline, ...finality },
    ordinaryStep: lineup
      ? preview.steps.find(({ stepId }) => stepId === lineup.evidence.stepId)
      : undefined,
    ordinaryBatch: match.observationPreview.batch,
  };
}

const reviewedHeadlinerSelection = lineupApprovalIntent.shape.artists;
type Selection = (typeof reviewedHeadlinerSelection)["_output"];
type HeadlinerItems = NonNullable<
  ReturnType<typeof diagnoseRecipeReplay>["observations"]["headliners"]
>["items"];

export function prepareHeadlinerReview(items: HeadlinerItems, input: unknown) {
  const selection = reviewedHeadlinerSelection.safeParse(input);
  if (!selection.success) return blocked("intentMismatch");
  const labels = items.map(({ value }) => value);
  const selected = new Map(selection.data.map((entry) => [entry.billingText, entry]));
  const ids = [...new Set(selection.data.map(({ artistId }) => artistId))];
  if (
    selected.size !== selection.data.length ||
    ids.length !== selected.size ||
    new Set(labels).size !== labels.length ||
    labels.length !== selected.size ||
    labels.some((label) => !selected.has(label))
  )
    return blocked("intentMismatch");
  return { status: "prepared" as const, artists: labels.map((label) => selected.get(label)!), ids };
}

export function projectReviewedHeadliners(
  items: HeadlinerItems,
  ordinaryLabels: readonly string[],
  roster: LineupPlanningBaseline,
  artists: Selection,
  identities: LineupPlanningIdentity[],
) {
  const byId = new Map(identities.map((identity) => [identity.id, identity]));
  const aliases = artistAliasIndex(identities);
  for (const { artistId, artist } of roster.lineup) {
    if (!byId.has(artistId)) aliases.add({ ...artist, id: artistId, slug: "" });
  }
  for (const { artistId, billingText, identitySha256 } of artists) {
    if (byId.get(artistId)?.identitySha256 !== identitySha256)
      return blocked("artistIdentityChanged");
    const owners = aliases(billingText);
    if (owners.length !== 1 || owners[0].id !== artistId) return blocked("artistBillingConflict");
  }
  return planHeadlinerAdditions(items, ordinaryLabels, roster, aliases);
}

/** Bind an explicit mapping to the same locked candidate, without authorizing any write. */
export async function lockRecipeHeadlinerPlan(
  tx: Prisma.TransactionClient,
  request: Parameters<typeof lockCompletedRecipeCandidate>[1],
  review: { evidenceIntent: unknown; artists: unknown },
) {
  if (review.evidenceIntent === undefined) return blocked("intentMismatch");
  const evidence = await lockRecipeHeadlinerEvidence(tx, request, review.evidenceIntent);
  if (evidence.status !== "planned") return evidence;
  const { proof, roster } = evidence;
  const prepared = prepareHeadlinerReview(proof.headliners.items, review.artists);
  if (prepared.status !== "prepared") return prepared;
  const { artists, ids } = prepared;
  const identities = await lockLinkedRecipeIdentities(tx, ids);
  const plan = projectReviewedHeadliners(
    proof.headliners.items,
    proof.ordinaryLineup?.value ?? [],
    roster,
    artists,
    identities,
  );
  if (plan.status === "blocked") return plan;
  return {
    ...plan,
    proof,
    festivalSlug: evidence.festivalSlug,
    intent: {
      action: "recipe.review-headliner-additions.v1" as const,
      evidence: evidence.intent,
      artists,
      additions: plan.additions,
    },
  };
}
