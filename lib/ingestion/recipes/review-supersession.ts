import { isDeepStrictEqual } from "node:util";
import { databaseTime, type Database } from "../../database.ts";
import { or } from "@prisma/orm-postgres/orm-client";
import type { z } from "zod";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  matchesRecipeStagingAudit,
  readRecipeSupersession,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
  recipeReviewPublicationKey,
  recipeSupersessionIntent,
  rejectionAction,
  supersessionAction,
} from "./review-receipt.ts";

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });

/** Close the exact unpublished work of a selection generation which can never be reactivated. */
export async function supersedeRecipeReview(
  database: Database,
  input: { candidateId: string; actorId: string; intent: z.input<typeof recipeSupersessionIntent> },
) {
  const { candidateId, actorId } = input;
  const intent = recipeSupersessionIntent.parse(input.intent);
  const { expectedGeneration, reason, ...expectedLineage } = intent;
  return database.transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
      const previous = await readRecipeSupersession(tx, candidateId, candidate);
      if (previous.status !== "missing") {
        return previous.status === "superseded" &&
          previous.actorId === actorId &&
          isDeepStrictEqual(previous.intent, intent)
          ? { status: "superseded" as const, ...previous.receipt }
          : blocked("decisionConflict");
      }

      if (
        !candidate ||
        candidate.reviewState !== "PENDING" ||
        candidate.publishable ||
        candidate.publishedAt ||
        candidate.reviewActor ||
        candidate.reviewedAt
      )
        return blocked("candidateNotPending");
      const lineage = recipeCandidateLineage(candidate);
      if (!lineage || !isDeepStrictEqual(lineage, expectedLineage))
        return blocked("captureMismatch");
      if (expectedGeneration <= lineage.generation) return blocked("attemptNotSuperseded");

      // Keep approval/claim lock order: selection, source, then candidate.
      // A competing selection changes the row version and invalidates this decision.
      const { CatalogPublication, FestivalSource, ImporterRecipeActivation, IngestionCandidate } =
        tx.orm.public;
      const selection = await ImporterRecipeActivation.where({
        sourceId: lineage.sourceId,
        generation: expectedGeneration,
      })
        .select("sourceId")
        .forShare()
        .first();
      if (!selection) return blocked("selectionChanged");
      const source = await FestivalSource.where({ id: lineage.sourceId })
        .select("leaseRecipeAttemptId", "leaseExpiresAt")
        .forShare()
        .first();
      if (!source) return blocked("selectionChanged");
      const now = await databaseTime(tx);
      if (
        source.leaseRecipeAttemptId === lineage.attemptPinId &&
        source.leaseExpiresAt &&
        source.leaseExpiresAt > now
      )
        return blocked("attemptLeaseLive");
      if (!(await matchesRecipeStagingAudit(tx, candidateId, lineage)))
        return blocked("stagingMismatch");
      const priorDecision = await tx.orm.public.AdminAuditEntry.where({ target: candidateId })
        .where((row) =>
          or(row.action.eq(rejectionAction), row.action.like("ingestion.recipe.approve-%")),
        )
        .select("id")
        .first();
      if (
        priorDecision ||
        (await CatalogPublication.where({ sourceId: recipeReviewPublicationKey(candidateId) })
          .select("id")
          .first())
      )
        return blocked("decisionConflict");

      const updated = await IngestionCandidate.where({
        id: candidateId,
        reviewState: "PENDING",
        publishable: false,
        publishedAt: null,
        reviewActor: null,
        reviewedAt: null,
      })
        .where((row) => row.attempt.some({ status: "REVIEW", recipeCaptureId: lineage.captureId }))
        .updateAndCount({ reviewState: "SUPERSEDED", reviewActor: actorId, reviewedAt: now });
      if (updated !== 1) return blocked("candidateNotPending");
      const reviewedAt = now.toISOString();
      const audit = await tx.orm.public.AdminAuditEntry.select("id").create({
        actorId,
        actorLabel: "administrator",
        action: supersessionAction,
        target: candidateId,
        resourceKey: lineage.sourceId,
        beforeValue: { reviewState: "PENDING" },
        afterValue: { reviewState: "SUPERSEDED" },
        metadata: { version: 1, intent, reviewedAt },
      });
      return {
        status: "superseded" as const,
        auditId: audit.id,
        reviewedAt,
        reason,
        generation: lineage.generation,
        expectedGeneration,
      };
    },
    { isolationLevel: "Serializable" },
  );
}
