import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { publishReviewedEditionOrganizer } from "../../catalog/publication.ts";
import { organizerObservation } from "../edition-organizer-collector.ts";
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
      const blocked = (
        reason: "decisionConflict" | "unsupportedClaims" | "intentMismatch" | "invalidOrganizer",
      ) => ({
        status: "blocked" as const,
        reason,
      });
      if (previous.status !== "missing") {
        return previous.status === "approved" &&
          previous.actorId === actorId &&
          isDeepStrictEqual(previous.intent, intent)
          ? approved(previous.auditId, previous.publicationId)
          : blocked("decisionConflict");
      }

      const match = await lockCompletedRecipeCandidate(tx, { candidateId, actorId, ...intent });
      if (match.status !== "applicationMatch") return match;
      const { attempt, baseline, checkedAt, preview, festivalSlug, observationPreview } = match;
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
        return blocked("unsupportedClaims");
      }
      const [claim] = claims;
      if (claim.value.name !== intent.name || proof.value !== intent.name)
        return blocked("intentMismatch");

      const organizer = organizerObservation.safeParse({
        sourceId: attempt.sourceId,
        editionId: attempt.editionId,
        festivalSlug,
        editionYear: baseline.year,
        startDate: baseline.startDate,
        endDate: baseline.endDate,
        name: intent.name,
        observedAt: proof.evidence.observedAt,
        sourceUrl: proof.evidence.url,
        contentHash: proof.evidence.documentSha256,
        excerpt: intent.name,
      });
      if (!organizer.success || organizer.data.name !== intent.name)
        return blocked("invalidOrganizer");

      const evidence = {
        candidateId,
        attemptPinId: attempt.id,
        generation: attempt.generation,
        ...observationPreview.batch.context,
        organizer: {
          sourceUrl: organizer.data.sourceUrl,
          observedAt: organizer.data.observedAt,
          documentSha256: organizer.data.contentHash,
          location: claim.evidence,
        },
      };
      const publication = await publishReviewedEditionOrganizer(tx, {
        sourceId: recipeReviewPublicationKey(candidateId),
        organizer: organizer.data,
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
