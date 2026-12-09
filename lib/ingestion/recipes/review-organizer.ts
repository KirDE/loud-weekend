import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { publishReviewedEditionOrganizer } from "../../catalog/publication.ts";
import type { OrganizerReviewEvent } from "./import-event.ts";
import { readOrganizerDefinitionExcerpt } from "./replay.ts";
import {
  readOrganizerEventBinding,
  requireOrganizerEventOperator,
} from "./review-organizer-event.ts";
import { planOrganizerReview } from "./review-organizer-plan.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  organizerApprovalAction,
  organizerApprovalIntent,
  readRecipeApproval,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

type OrganizerIntent = z.infer<typeof organizerApprovalIntent>;
type OrganizerEventBinding = NonNullable<Awaited<ReturnType<typeof readOrganizerEventBinding>>>;
type CompletedCandidate = Extract<
  Awaited<ReturnType<typeof lockCompletedRecipeCandidate>>,
  { status: "applicationMatch" }
>;

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });
const approved = (auditId: string, publicationId: string | null) => ({
  status: "approved" as const,
  auditId,
  publicationId,
});
const transaction = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };
const decisionSource = (stamped?: boolean) =>
  stamped ? ("organizerEvent" as const) : ("administrator" as const);

function organizerReviewEvidence(
  match: CompletedCandidate,
  name: string,
  requireObservedInterval: boolean,
) {
  const { attempt, baseline, preview, festivalSlug, observationPreview, entryUrl } = match;
  const plan = planOrganizerReview({
    preview,
    observationPreview,
    sourceId: attempt.sourceId,
    editionId: attempt.editionId,
    festivalSlug,
    editionYear: baseline.year,
    sourceUrl: entryUrl,
    startDate: baseline.startDate,
    endDate: baseline.endDate,
    name,
    requireObservedInterval,
  });
  if (plan.status === "blocked") return plan;
  const { organizer, location } = plan;
  const observation = preview.observations.organizerName;
  const interval = observation?.interval;
  const excerpt = observation && interval ? readOrganizerDefinitionExcerpt(observation) : null;
  if ((interval || requireObservedInterval) && !excerpt) return blocked("unsupportedClaims");
  return {
    status: "planned" as const,
    organizer,
    evidence: {
      sourceUrl: organizer.sourceUrl,
      observedAt: organizer.observedAt,
      documentSha256: organizer.contentHash,
      location,
      ...(interval && excerpt && { interval, excerpt }),
    },
  };
}

function eventProjection(
  { editionId, editionYear, revision, generation }: OrganizerEventBinding,
  intent: OrganizerIntent,
) {
  return { editionId, editionYear, revision, generation, intent };
}

/** Re-read exactly the completed review represented by an outbox event. */
export function inspectRecipeOrganizerEvent(
  db: PrismaClient,
  { actorId, event }: { actorId: string; event: OrganizerReviewEvent },
) {
  requireOrganizerEventOperator(actorId);
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    const binding = await readOrganizerEventBinding(tx, event);
    if (!binding) return blocked("eventMismatch");
    const { captureId, manifestSha256, completedAt } = binding;
    const previous = await readRecipeApproval(tx, event.candidateId, {
      includeOrganizerEvidence: true,
      event: { eventId: event.eventId, completedAt },
    });
    if (previous.status !== "missing") {
      return previous.status === "approved" &&
        previous.actorId === actorId &&
        previous.organizerEvidence &&
        "name" in previous.intent
        ? {
            ...approved(previous.auditId, previous.publicationId),
            decisionSource: decisionSource(previous.organizerEventMatched),
            ...eventProjection(binding, previous.intent),
            organizerEvidence: previous.organizerEvidence,
          }
        : blocked("decisionConflict");
    }

    const match = await lockCompletedRecipeCandidate(tx, {
      candidateId: event.candidateId,
      captureId,
      manifestSha256,
      actorId,
    });
    if (match.status !== "applicationMatch") {
      // Generic preflight can include other diagnostic details. An event reply
      // returns a bounded organizer decision or a reason only.
      return blocked(match.reason);
    }
    if (match.completedAt !== completedAt) return blocked("eventMismatch");
    const name = match.preview.observations.organizerName?.value;
    if (!name) return blocked("unsupportedClaims");
    const plan = organizerReviewEvidence(match, name, true);
    if (plan.status === "blocked") return plan;
    return {
      status: "ready" as const,
      ...eventProjection(binding, { captureId, manifestSha256, name }),
      organizerEvidence: plan.evidence,
    };
  }, transaction);
}

/** Approve exactly the sealed organizer value; other claims require their own review workflow. */
export function approveRecipeOrganizer(
  db: PrismaClient,
  input: z.input<typeof organizerApprovalIntent> & { candidateId: string; actorId: string },
  event?: OrganizerReviewEvent,
) {
  const { candidateId, actorId, ...rawIntent } = input;
  const intent = organizerApprovalIntent.parse(rawIntent);
  if (event) requireOrganizerEventOperator(actorId);
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    const binding = event ? await readOrganizerEventBinding(tx, event) : null;
    if (
      event &&
      (!binding ||
        candidateId !== event.candidateId ||
        binding.captureId !== intent.captureId ||
        binding.manifestSha256 !== intent.manifestSha256)
    ) {
      return blocked("eventMismatch");
    }
    const previous = await readRecipeApproval(tx, candidateId, {
      includeOrganizerEvidence: Boolean(binding),
      ...(event &&
        binding && {
          event: { eventId: event.eventId, completedAt: binding.completedAt },
        }),
    });
    if (previous.status !== "missing") {
      return previous.status === "approved" &&
        previous.actorId === actorId &&
        (!binding || previous.organizerEvidence) &&
        isDeepStrictEqual(previous.intent, intent)
        ? {
            ...approved(previous.auditId, previous.publicationId),
            ...(binding && { decisionSource: decisionSource(previous.organizerEventMatched) }),
          }
        : blocked("decisionConflict");
    }

    const match = await lockCompletedRecipeCandidate(tx, { candidateId, actorId, ...intent });
    if (match.status !== "applicationMatch") return binding ? blocked(match.reason) : match;
    if (binding && match.completedAt !== binding.completedAt) return blocked("eventMismatch");
    const plan = organizerReviewEvidence(match, intent.name, Boolean(binding));
    if (plan.status === "blocked") return plan;
    const { attempt, checkedAt, observationPreview } = match;
    const evidence = {
      candidateId,
      attemptPinId: attempt.id,
      generation: attempt.generation,
      ...observationPreview.batch.context,
      organizer: plan.evidence,
      ...(event &&
        binding && {
          organizerEvent: { eventId: event.eventId, completedAt: binding.completedAt },
        }),
    };
    const publication = await publishReviewedEditionOrganizer(tx, {
      sourceId: recipeReviewPublicationKey(candidateId),
      organizer: plan.organizer,
      actorLabel: "administrator",
      evidence,
    });
    const decision = await recordRecipeApproval(tx, {
      candidateId,
      actorId,
      checkedAt,
      publicationId: publication?.id ?? null,
      action: organizerApprovalAction,
      metadata: { intent, ...evidence },
    });
    return event ? { ...decision, decisionSource: decisionSource(true) } : decision;
  }, transaction);
}
