import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { publishReviewedLinkedAdmission } from "../../catalog/publication.ts";
import { readAdmissionEventHold, recordAdmissionEventHold } from "./admission-event-hold.ts";
import { recordConfirmedDates } from "./confirmed-dates.ts";
import { RecipeAdministratorRequiredError } from "./drafts.ts";
import { readAdmissionReviewEvent, type AdmissionReviewEvent } from "./import-event.ts";
import {
  linkedAdmissionIntent,
  projectLinkedAdmissionPlan,
} from "./review-linked-admission-plan.ts";
import {
  readLinkedAdmissionApproval,
  type AdmissionEventStamp,
} from "./review-linked-admission-receipt.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  linkedAdmissionApprovalAction,
  matchRecipeRejectionReceipt,
  matchesRecipeStagingAudit,
  readRecipeRejectionReceipt,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

export const linkedAdmissionKey = linkedAdmissionIntent.omit({ decisionSha256: true });
type Intent = z.infer<typeof linkedAdmissionIntent>;
type ReviewKey = z.infer<typeof linkedAdmissionKey> & { candidateId: string; actorId: string };
const transaction = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };
const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });
const decisionConflict = blocked("decisionConflict");

async function lockLinkedAdmissionPlan(tx: Prisma.TransactionClient, key: ReviewKey) {
  const match = await lockCompletedRecipeCandidate(tx, { ...key, profile: "linkedAdmission" });
  if (match.status !== "applicationMatch")
    return { status: "blocked" as const, reason: match.reason };
  if (match.baseline.version !== 4 || !match.admissionObservation)
    return blocked("admissionEvidenceUnproven");
  const plan = projectLinkedAdmissionPlan({
    ...key,
    sourceId: match.attempt.sourceId,
    attemptPinId: match.attempt.id,
    generation: match.attempt.generation,
    baseline: match.baseline,
    observation: match.admissionObservation,
    preview: match.preview,
  });
  return plan.status === "planned" ? { status: "matched" as const, match, plan } : plan;
}

type Matched = Extract<Awaited<ReturnType<typeof lockLinkedAdmissionPlan>>, { status: "matched" }>;

async function applyLinkedAdmission(
  tx: Prisma.TransactionClient,
  { actorId, candidateId }: ReviewKey,
  { match, plan }: Matched,
  confirmDateCorrection: boolean,
  admissionEvent?: AdmissionEventStamp,
) {
  const { intent, changes, observation } = plan;
  const evidence = { intent, observation, changes, confirmedDateCorrection: confirmDateCorrection };
  const applied = await publishReviewedLinkedAdmission(tx, {
    sourceId: recipeReviewPublicationKey(candidateId),
    editionId: plan.editionId,
    festivalSlug: match.festivalSlug,
    editionYear: plan.editionYear,
    changes,
    observedAt: plan.observedAt,
    reviewedAt: match.checkedAt,
    evidence,
  });
  if (applied.status === "blocked") return applied;
  const { homepage } = observation;
  const [entry] = match.preview.steps;
  if (homepage && entry.outcome === "collected") {
    const evidence = { observedAt: entry.evidence.observedAt, urls: [entry.evidence.url] };
    await recordConfirmedDates(tx, match.baseline, homepage, () => evidence);
  }
  return recordRecipeApproval(tx, {
    actorId,
    candidateId,
    checkedAt: match.checkedAt,
    publicationId: applied.status === "published" ? applied.publicationId : null,
    action: linkedAdmissionApprovalAction,
    metadata: {
      intent,
      attemptPinId: match.attempt.id,
      changes,
      confirmedDateCorrection: confirmDateCorrection,
      ...(admissionEvent && { admissionEvent }),
    },
  });
}

/** Show a bounded plan, or reconcile the original decision after selection or body expiry. */
export function inspectLinkedAdmissionReview(db: PrismaClient, key: ReviewKey) {
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, key.actorId);
    const previous = await readLinkedAdmissionApproval(tx, key.candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.intent.captureId !== key.captureId ||
        previous.intent.manifestSha256 !== key.manifestSha256
      )
        return decisionConflict;
      const { actorId: _actorId, ...receipt } = previous;
      return receipt;
    }
    const locked = await lockLinkedAdmissionPlan(tx, key);
    if (locked.status !== "matched") return locked;
    return locked.plan;
  }, transaction);
}

/** Decide the exact server plan in the existing completed-candidate transaction. */
export function approveLinkedAdmissionReview(
  db: PrismaClient,
  input: {
    actorId: string;
    candidateId: string;
    intent: Intent;
    confirmDateCorrection: boolean;
  },
) {
  const { actorId, candidateId, confirmDateCorrection } = input;
  const intent = linkedAdmissionIntent.parse(input.intent);
  const key = {
    actorId,
    candidateId,
    captureId: intent.captureId,
    manifestSha256: intent.manifestSha256,
  };
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    const previous = await readLinkedAdmissionApproval(tx, candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        previous.actorId !== actorId ||
        previous.confirmedDateCorrection !== confirmDateCorrection ||
        !isDeepStrictEqual(previous.intent, intent)
      )
        return decisionConflict;
      return {
        status: "approved" as const,
        auditId: previous.auditId,
        publicationId: previous.publicationId,
      };
    }
    const locked = await lockLinkedAdmissionPlan(tx, key);
    if (locked.status !== "matched") return locked;
    const { plan } = locked;
    if (!isDeepStrictEqual(plan.intent, intent)) return blocked("intentMismatch");
    if (plan.requiresDateCorrection !== confirmDateCorrection)
      return blocked(
        plan.requiresDateCorrection ? "dateCorrectionConfirmationRequired" : "intentMismatch",
      );
    return applyLinkedAdmission(tx, key, locked, confirmDateCorrection);
  }, transaction);
}

type AdmissionEventCommand = { actorId: string; event: AdmissionReviewEvent } & (
  | { operation: "inspectAdmissionEvent" }
  | { operation: "approveAdmissionEvent" | "holdAdmissionEvent"; decisionSha256: string }
);

/** The installed operator command can review only the exact persisted importer event. */
export async function reviewLinkedAdmissionEvent(db: PrismaClient, command: AdmissionEventCommand) {
  const { actorId, event } = command;
  if (actorId !== OPERATOR_ID)
    throw new RecipeAdministratorRequiredError("Admission events require the operator");
  const { candidateId, captureId, manifestSha256 } = event;
  const key = { actorId, candidateId, captureId, manifestSha256 };
  const requestedDigest =
    command.operation === "inspectAdmissionEvent" ? null : command.decisionSha256;
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    const completedAt = await readAdmissionReviewEvent(tx, event);
    if (!completedAt) return blocked("eventMismatch");

    const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
    const lineage = recipeCandidateLineage(candidate);
    if (
      !lineage ||
      lineage.captureId !== captureId ||
      lineage.manifestSha256 !== manifestSha256 ||
      lineage.sourceId !== event.sourceId ||
      lineage.editionId !== event.editionId ||
      lineage.generation !== event.generation ||
      lineage.attemptPinId !== event.attemptId
    )
      return blocked("eventMismatch");

    const hold = await readAdmissionEventHold(tx, event, completedAt);
    const matchingHold =
      hold.status === "recorded" &&
      (requestedDigest === null || requestedDigest === hold.decisionSha256);
    const heldDisposition = matchingHold
      ? { status: "blocked" as const, reason: "evidenceUncertain", auditId: hold.auditId }
      : hold.status === "missing"
        ? null
        : decisionConflict;
    // An exact hold retry recovers its own receipt even if an administrator later decides the candidate.
    if (command.operation === "holdAdmissionEvent" && heldDisposition) return heldDisposition;

    const stamp = { eventId: event.eventId, completedAt };
    const previous = await readLinkedAdmissionApproval(tx, candidateId);
    if (previous.status !== "missing") {
      if (
        previous.status !== "approved" ||
        (previous.admissionEvent &&
          (previous.actorId !== actorId || !isDeepStrictEqual(previous.admissionEvent, stamp))) ||
        (requestedDigest !== null && requestedDigest !== previous.intent.decisionSha256)
      )
        return decisionConflict;
      return {
        status: "approved" as const,
        auditId: previous.auditId,
        publicationId: previous.publicationId,
        decisionSource: previous.admissionEvent
          ? ("admissionEvent" as const)
          : ("administrator" as const),
      };
    }

    if (candidate?.reviewState === "REJECTED") {
      const rejection = await readRecipeRejectionReceipt(tx, candidateId);
      return rejection.status === "recorded" &&
        rejection.attemptPinId === event.attemptId &&
        rejection.intent.captureId === captureId &&
        rejection.intent.manifestSha256 === manifestSha256 &&
        matchRecipeRejectionReceipt(candidate, rejection) &&
        (await matchesRecipeStagingAudit(tx, candidateId, lineage))
        ? blocked("candidateRejected")
        : decisionConflict;
    }
    if (heldDisposition) return heldDisposition;
    const locked = await lockLinkedAdmissionPlan(tx, key);
    if (locked.status !== "matched") return locked;
    const { plan, match } = locked;
    if (match.completedAt !== completedAt) return blocked("attemptNotCurrent");
    if (plan.requiresDateCorrection) return blocked("dateCorrectionConfirmationRequired");
    if (requestedDigest === null) {
      const { ordinaryAdmission } = match.preview.observations;
      return {
        status: "ready" as const,
        editionYear: plan.editionYear,
        documents: match.preview.documents,
        observation: plan.observation,
        products: ordinaryAdmission?.pricedAdmission?.products ?? [],
        changes: plan.changes.map(({ field, before, after }) => ({ field, before, after })),
        decisionSha256: plan.intent.decisionSha256,
      };
    }
    if (requestedDigest !== plan.intent.decisionSha256) return blocked("intentMismatch");
    if (command.operation === "holdAdmissionEvent")
      return recordAdmissionEventHold(tx, event, completedAt, requestedDigest);
    const result = await applyLinkedAdmission(tx, key, locked, false, stamp);
    return result.status === "approved"
      ? { ...result, decisionSource: "admissionEvent" as const }
      : result;
  }, transaction);
}
