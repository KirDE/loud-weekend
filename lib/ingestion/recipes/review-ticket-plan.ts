import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { migrationDigest } from "../recipe-migration-parity.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import type { diagnoseRecipeReplay } from "./replay.ts";
import { lockCompletedRecipeCandidate } from "./review-preflight.ts";

type TicketBaseline = Extract<RecipeCatalogueContext, { version: 4 }>;
type CandidateKey = {
  candidateId: string;
  captureId: string;
  manifestSha256: string;
  sourceId: string;
  pinId: string;
};
const blocked = <T extends string>(reason: T) => ({ status: "blocked" as const, reason });

/** Pure projection for trusted sealed-replay output. Never accepts evidence from a review request. */
export function projectRecipeTicketPlan(
  key: CandidateKey,
  baseline: TicketBaseline,
  preview: ReturnType<typeof diagnoseRecipeReplay>,
  submittedIntent?: unknown,
) {
  const stock = preview.observations.ordinaryAdmission;
  if (
    !stock ||
    !preview.requiredCollectionComplete ||
    preview.editionYear !== baseline.year ||
    stock.editionProof.observedYear !== baseline.year
  )
    return blocked("ticketEvidenceUnproven");

  const step = preview.steps.find(({ stepId }) => stepId === stock.evidence.stepId);
  if (
    !step?.required ||
    step.outcome !== "collected" ||
    !isDeepStrictEqual(step.evidence, stock.evidence)
  )
    return blocked("ticketEvidenceUnproven");

  const before = baseline.tickets.ticketStatus;
  const after = stock.value === "available" ? ("AVAILABLE" as const) : ("SOLD_OUT" as const);
  const proof = { stock, discovery: step.discovery ?? null };
  // The evidence URL identifies a document, not a separately verified purchase destination.
  const intent = {
    action: "recipe.review-ticket-status.v1" as const,
    ...key,
    editionId: baseline.editionId,
    editionYear: baseline.year,
    baselineSha256: migrationDigest(baseline),
    decisionSha256: migrationDigest({ proof, before, after }),
  };
  if (submittedIntent !== undefined && !isDeepStrictEqual(intent, submittedIntent))
    return blocked("intentMismatch");
  return { status: "planned" as const, intent, before, after, changed: before !== after, proof };
}

/** Internal planner only, in the caller's serializable transaction; no approval or catalogue writes. */
export async function lockRecipeTicketPlan(
  tx: Prisma.TransactionClient,
  request: Parameters<typeof lockCompletedRecipeCandidate>[1],
  submittedIntent?: unknown,
) {
  const match = await lockCompletedRecipeCandidate(tx, request);
  if (match.status !== "applicationMatch") return match;
  const { candidateId, captureId, manifestSha256, attempt, baseline, preview } = match;
  if (baseline.version !== 4) return blocked("ticketBaselineUnavailable");
  const plan = projectRecipeTicketPlan(
    { candidateId, captureId, manifestSha256, sourceId: attempt.sourceId, pinId: attempt.id },
    baseline,
    preview,
    submittedIntent,
  );
  return plan.status === "planned"
    ? { ...plan, festivalSlug: match.festivalSlug, checkedAt: match.checkedAt }
    : plan;
}
