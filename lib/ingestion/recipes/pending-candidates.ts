import { and } from "@prisma/orm-postgres/orm-client";
import type { Database } from "../../database.ts";
import { inspectStagedRecipeReview } from "./review-preflight.ts";

/**
 * List the newest pending candidates of a source and whether an administrator can decide each one.
 * Only the latest check of the current selection can be reviewed. A candidate of an earlier selection
 * can be superseded. An older candidate of the current selection allows neither.
 */
export async function listPendingRecipeCandidates(
  database: Database,
  { sourceId, actorId }: { sourceId: string; actorId: string },
) {
  const { ImporterRecipeActivation, IngestionCandidate } = database.orm.public;
  const selection = await ImporterRecipeActivation.where({ sourceId }).select("generation").first();
  const pending = await IngestionCandidate.where({ reviewState: "PENDING" })
    .where((row) =>
      row.attempt.some((attempt) =>
        and(attempt.status.eq("REVIEW"), attempt.recipeCapture.some({ sourceId })),
      ),
    )
    .include("attempt", (attempt) =>
      attempt.include("recipeCapture", (run) =>
        run.include("pin", (pin) => pin.include("liveLease").include("completedReview")),
      ),
    )
    .orderBy([(row) => row.createdAt.desc(), (row) => row.id.desc()])
    .limit(50)
    .all();
  return Promise.all(
    pending.map(async ({ id, createdAt, attempt }) => {
      const pin = attempt?.recipeCapture?.pin;
      let decidable = !!pin && !!selection && pin.generation < selection.generation;
      if (!decidable && (pin?.completedReview || pin?.liveLease)) {
        const review = await inspectStagedRecipeReview(database, { candidateId: id, actorId });
        decidable = review.status === "pendingMatch";
      }
      return { id, createdAt, decidable };
    }),
  );
}
