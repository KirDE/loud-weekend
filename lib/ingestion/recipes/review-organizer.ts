import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { publishReviewedEditionOrganizer } from "../../catalog/publication.ts";
import { readOrganizerDefinitionExcerpt } from "./replay.ts";
import { planOrganizerReview } from "./review-organizer-plan.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  organizerApprovalAction,
  organizerApprovalIntent,
  readRecipeApproval,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

/** Approve exactly the sealed organizer value; other claims require their own review workflow. */
export function approveRecipeOrganizer(
  db: PrismaClient,
  input: z.input<typeof organizerApprovalIntent> & { candidateId: string; actorId: string },
) {
  const { candidateId, actorId, ...rawIntent } = input;
  const intent = organizerApprovalIntent.parse(rawIntent);
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const previous = await readRecipeApproval(tx, candidateId);
      const approved = (auditId: string, publicationId: string | null) => ({
        status: "approved" as const,
        auditId,
        publicationId,
      });
      if (previous.status !== "missing") {
        return previous.status === "approved" &&
          previous.actorId === actorId &&
          isDeepStrictEqual(previous.intent, intent)
          ? approved(previous.auditId, previous.publicationId)
          : { status: "blocked" as const, reason: "decisionConflict" as const };
      }

      const match = await lockCompletedRecipeCandidate(tx, { candidateId, actorId, ...intent });
      if (match.status !== "applicationMatch") return match;
      const { attempt, baseline, checkedAt, preview, festivalSlug, observationPreview, entryUrl } =
        match;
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
        name: intent.name,
      });
      if (plan.status === "blocked") return plan;
      const { organizer, location } = plan;
      const observation = preview.observations.organizerName;
      const interval = observation?.interval;
      const excerpt = observation && interval ? readOrganizerDefinitionExcerpt(observation) : null;
      if (interval && !excerpt) return { status: "blocked" as const, reason: "unsupportedClaims" };

      const evidence = {
        candidateId,
        attemptPinId: attempt.id,
        generation: attempt.generation,
        ...observationPreview.batch.context,
        organizer: {
          sourceUrl: organizer.sourceUrl,
          observedAt: organizer.observedAt,
          documentSha256: organizer.contentHash,
          location,
          ...(interval && excerpt && { interval, excerpt }),
        },
      };
      const publication = await publishReviewedEditionOrganizer(tx, {
        sourceId: recipeReviewPublicationKey(candidateId),
        organizer,
        actorLabel: "administrator",
        evidence,
      });
      return recordRecipeApproval(tx, {
        candidateId,
        actorId,
        checkedAt,
        publicationId: publication?.id ?? null,
        action: organizerApprovalAction,
        metadata: { intent, ...evidence },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
