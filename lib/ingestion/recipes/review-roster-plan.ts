import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { migrationDigest } from "../recipe-migration-parity.ts";
import {
  lockRecipeHeadlinerEvidence,
  prepareHeadlinerReview,
  projectReviewedHeadliners,
} from "./review-headliner-plan.ts";
import { lockLinkedRecipeIdentities } from "./review-identities.ts";
import {
  finalLineupBlocksAdditions,
  planLineupReview,
  prepareLineupReview,
} from "./review-lineup-plan.ts";
import { lineupApprovalIntent } from "./review-receipt.ts";

const blocked = <T extends string>(reason: T) => ({ status: "blocked" as const, reason });

/** Plan both additive billing groups from one candidate and one locked identity snapshot. No writes. */
export async function lockRecipeRosterPlan(
  tx: Prisma.TransactionClient,
  request: Parameters<typeof lockRecipeHeadlinerEvidence>[1],
  review: { evidenceIntent: unknown; headliners: unknown; lineup: unknown },
) {
  if (review.evidenceIntent === undefined) return blocked("intentMismatch");
  const evidence = await lockRecipeHeadlinerEvidence(tx, request, review.evidenceIntent);
  if (evidence.status !== "planned") return evidence;
  const { proof, roster, ordinaryStep, ordinaryBatch } = evidence;
  const ordinary = proof.ordinaryLineup;
  if (
    !ordinary?.items.length ||
    ordinary.editionProof.observedYear !== roster.year ||
    !ordinaryStep?.required ||
    ordinaryStep.outcome !== "collected" ||
    !isDeepStrictEqual(ordinaryStep.evidence, ordinary.evidence)
  )
    return blocked("lineupEvidenceUnproven");

  const featured = prepareHeadlinerReview(proof.headliners.items, review.headliners);
  if (featured.status !== "prepared") return featured;
  const selected = lineupApprovalIntent.shape.artists.safeParse(review.lineup);
  const labels = ordinary.items.map(({ value }) => value);
  if (!selected.success || new Set(labels).size !== labels.length) return blocked("intentMismatch");
  const regular = prepareLineupReview(ordinaryBatch, selected.data);
  if (regular.status !== "prepared") return regular;
  if (
    labels.length !== regular.selected.size ||
    labels.some((label) => !regular.selected.has(label))
  )
    return blocked("intentMismatch");
  const ids = [...featured.ids, ...regular.ids];
  if (new Set(ids).size !== ids.length) return blocked("ambiguousRosterBilling");
  const regularIds = new Set(regular.ids);
  if (
    roster.lineup.some(({ artistId, billing }) => regularIds.has(artistId) && billing !== "LINEUP")
  )
    return blocked("lineupChangeRequiresReview");

  const identities = await lockLinkedRecipeIdentities(tx, ids);
  const headliners = projectReviewedHeadliners(
    proof.headliners.items,
    labels,
    roster,
    featured.artists,
    identities,
  );
  if (headliners.status === "blocked") return headliners;
  const lineup = planLineupReview(regular, roster.lineup, identities);
  if (lineup.status === "blocked") return lineup;
  if (lineup.additions.length && finalLineupBlocksAdditions(roster))
    return blocked("finalLineupRequiresReview");

  const combinedProof = {
    ...proof,
    ordinaryLineup: ordinary,
    ordinaryDiscovery: ordinaryStep.discovery ?? null,
  };
  return {
    status: "planned" as const,
    festivalSlug: evidence.festivalSlug,
    proof: combinedProof,
    intent: {
      action: "recipe.review-roster-additions.v1" as const,
      evidence: evidence.intent,
      proofSha256: migrationDigest(combinedProof),
      headliners: { artists: featured.artists, additions: headliners.additions },
      lineup: {
        artists: labels.map((label) => regular.selected.get(label)!),
        additions: lineup.additions,
      },
    },
  };
}
