import { Prisma, type PrismaClient } from "@prisma/client";
import { createRecipeAcquirer } from "./acquisition.ts";
import { loadApplicableRecipeDraft, requireRecipeAdministrator } from "./drafts.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import { recipeCollectionOutcome } from "./replay.ts";

/** Administrator-only diagnostics. The transport limiter is the only mutable dependency. */
export async function inspectRecipeShadow(
  db: PrismaClient,
  { actorId, sourceId, revision }: { actorId: string; sourceId: string; revision: number },
  requestForBinding = createNativeRecipeRequest,
) {
  const { binding, recipe } = await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await requireRecipeAdministrator(tx, actorId);
      return loadApplicableRecipeDraft(tx, { sourceId, revision });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );

  const acquire = createRecipeAcquirer(
    requestForBinding(binding),
    Date.now,
    createPostgresRecipeOriginBudget(db),
  );
  const { replay, failures } = await acquire(binding, recipe);
  return {
    mode: "shadow" as const,
    collection: recipeCollectionOutcome(replay.steps),
    replay,
    failures,
  };
}
