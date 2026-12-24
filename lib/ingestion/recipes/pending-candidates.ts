import type { PrismaClient } from "@prisma/client";
import { inspectStagedRecipeReview } from "./review-preflight.ts";

/**
 * List the newest pending candidates of a source and whether an administrator can decide each one.
 * Only the latest check of the current selection can be reviewed. A candidate of an earlier selection
 * can be superseded. An older candidate of the current selection allows neither.
 */
export async function listPendingRecipeCandidates(
  db: PrismaClient,
  { sourceId, actorId }: { sourceId: string; actorId: string },
) {
  const selection = await db.importerRecipeActivation.findUnique({
    where: { sourceId },
    select: { generation: true },
  });
  const pending = await db.ingestionCandidate.findMany({
    where: {
      reviewState: "PENDING",
      attempt: { status: "REVIEW", recipeCapture: { sourceId } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 50,
    select: {
      id: true,
      createdAt: true,
      attempt: {
        select: {
          recipeCapture: {
            select: {
              pin: {
                select: {
                  generation: true,
                  liveLease: { select: { id: true } },
                  completedReview: { select: { id: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  return Promise.all(
    pending.map(async ({ id, createdAt, attempt }) => {
      const pin = attempt.recipeCapture?.pin;
      let decidable = !!pin && !!selection && pin.generation < selection.generation;
      if (!decidable && (pin?.completedReview || pin?.liveLease)) {
        const review = await inspectStagedRecipeReview(db, { candidateId: id, actorId });
        decidable = review.status === "pendingMatch";
      }
      return { id, createdAt, decidable };
    }),
  );
}
