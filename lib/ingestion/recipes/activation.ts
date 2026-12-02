import { Prisma, type PrismaClient } from "@prisma/client";
import { loadApplicableRecipeDraft, requireRecipeAdministrator, type Captures } from "./drafts.ts";
import { replayRecipe } from "./replay.ts";

type ActivationTarget = { revision: number; captures: Captures } | null;

type ActivationChange = {
  sourceId: string;
  actorId: string;
  expectedGeneration: number;
  target: ActivationTarget;
};

/** Internal control plane only; selecting a revision does not schedule an import. */
export async function changeRecipeActivation(db: PrismaClient, change: ActivationChange) {
  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, change.actorId);
      const where = { sourceId: change.sourceId };
      const current = await tx.importerRecipeActivation.findUnique({ where });
      if ((current?.generation ?? 0) !== change.expectedGeneration)
        throw new Error("Recipe activation has changed");
      const revision = change.target?.revision ?? null;
      if ((current?.revision ?? null) === revision)
        throw new Error("Recipe activation is unchanged");

      let editionId: string | null = null;
      let documents: Prisma.InputJsonValue = [];
      if (change.target) {
        const pair = await loadApplicableRecipeDraft(tx, {
          ...where,
          revision: change.target.revision,
        });
        editionId = pair.editionId;
        const checkedAt = Date.now();
        const replay = replayRecipe(pair.binding, pair.recipe, change.target.captures);
        if (replay.documents.some((document) => Date.parse(document.observedAt) > checkedAt)) {
          throw new Error("Recipe evidence cannot be observed after activation");
        }
        documents = replay.documents;
      }

      const generation = change.expectedGeneration + 1;
      const next = current
        ? await tx.importerRecipeActivation.update({
            where: { ...where, generation: current.generation },
            data: { revision, generation },
          })
        : await tx.importerRecipeActivation.create({ data: { ...where, revision, generation } });

      await tx.adminAuditEntry.create({
        data: {
          actorId: change.actorId,
          actorLabel: "importer-recipe-operator",
          action: "importer.recipe.selection.changed",
          resourceKey: change.sourceId,
          beforeValue: {
            revision: current?.revision ?? null,
            generation: current?.generation ?? 0,
          },
          afterValue: { revision, generation, editionId, documents },
        },
      });
      return next;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/** One DB snapshot for the selection and its exact, immutable pair. */
export async function pinActiveRecipe(db: PrismaClient, sourceId: string) {
  return db.$transaction(
    async (tx) => {
      const selection = await tx.importerRecipeActivation.findUnique({ where: { sourceId } });
      if (selection?.revision == null) return null;
      const pair = await loadApplicableRecipeDraft(tx, { sourceId, revision: selection.revision });
      return { ...pair, sourceId, revision: selection.revision, generation: selection.generation };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
