import { Prisma, type PrismaClient } from "@prisma/client";
import { replayRecipe } from "./replay.ts";
import { validateRecipePair } from "./schema.ts";

export type Captures = Parameters<typeof replayRecipe>[2];

type PreviewCaptures =
  | { mode: "shared"; captures: Captures }
  | { mode: "per-revision"; before: Captures; after: Captures };

function registeredSource(db: Pick<Prisma.TransactionClient, "festivalSource">, id: string) {
  return db.festivalSource.findUnique({
    where: { id },
    include: { edition: { select: { year: true, festivalId: true, recordState: true } } },
  });
}

function assertSource(
  source: Awaited<ReturnType<typeof registeredSource>>,
  binding: ReturnType<typeof validateRecipePair>["binding"],
  editionId: string,
) {
  if (
    !source?.edition ||
    source.edition.recordState === "ARCHIVED" ||
    source.editionId !== editionId ||
    source.edition.year !== binding.editionYear ||
    source.editionYear !== binding.editionYear ||
    source.festivalId !== source.edition.festivalId ||
    source.url !== binding.origin + binding.entryPath
  )
    throw new Error("Recipe does not match the registered source and edition");
}

// Internal DB capability only. Not a route or an ingestion-agent grant.
export async function requireRecipeAdministrator(
  db: Pick<Prisma.TransactionClient, "user">,
  actorId: string,
) {
  const actor = await db.user.findUnique({ where: { id: actorId }, select: { role: true } });
  if (actor?.role !== "ADMIN") throw new Error("Recipe configuration requires an administrator");
}

export async function registerRecipeDraft(
  db: PrismaClient,
  scope: { sourceId: string; editionId: string; actorId: string },
  bindingInput: unknown,
  recipeInput: unknown,
) {
  const { binding, recipe } = validateRecipePair(bindingInput, recipeInput);
  if (binding.revision !== recipe.revision) throw new Error("Draft revisions must match");
  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, scope.actorId);
      const source = await registeredSource(tx, scope.sourceId);
      assertSource(source, binding, scope.editionId);
      const draft = await tx.importerRecipeDraft.create({
        data: {
          sourceId: scope.sourceId,
          editionId: scope.editionId,
          revision: recipe.revision,
          binding,
          recipe,
        },
        select: { sourceId: true, revision: true },
      });
      await tx.adminAuditEntry.create({
        data: {
          actorId: scope.actorId,
          actorLabel: "importer-recipe-operator",
          action: "importer.recipe.draft.registered",
          resourceKey: draft.sourceId,
          afterValue: { revision: draft.revision, editionId: scope.editionId },
        },
      });
      return draft;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

type DraftKey = { sourceId: string; revision: number };

// Historical reads use the immutable authorization captured at registration.
async function loadRecipeDraft(db: Pick<PrismaClient, "importerRecipeDraft">, key: DraftKey) {
  const draft = await db.importerRecipeDraft.findUniqueOrThrow({
    where: { sourceId_revision: key },
  });
  const { binding, recipe } = validateRecipePair(draft.binding, draft.recipe);
  if (binding.revision !== key.revision || recipe.revision !== key.revision) {
    throw new Error("Stored recipe revision does not match its key");
  }
  return { binding, recipe, editionId: draft.editionId };
}

// A retained historical route is not permission to use it for new work.
export async function loadApplicableRecipeDraft(tx: Prisma.TransactionClient, key: DraftKey) {
  const draft = await loadRecipeDraft(tx, key);
  assertSource(await registeredSource(tx, key.sourceId), draft.binding, draft.editionId);
  return draft;
}

export async function replayRecipeDraft(
  db: Pick<PrismaClient, "importerRecipeDraft">,
  key: DraftKey,
  captures: Captures,
) {
  const { binding, recipe } = await loadRecipeDraft(db, key);
  return replayRecipe(binding, recipe, captures);
}

export async function diffRecipeDrafts(
  db: Pick<PrismaClient, "importerRecipeDraft">,
  sourceId: string,
  revisions: { before: number; after: number },
  input: PreviewCaptures,
) {
  const beforeCaptures = input.mode === "shared" ? input.captures : input.before;
  const afterCaptures = input.mode === "shared" ? input.captures : input.after;
  const [before, after] = await Promise.all([
    replayRecipeDraft(db, { sourceId, revision: revisions.before }, beforeCaptures),
    replayRecipeDraft(db, { sourceId, revision: revisions.after }, afterCaptures),
  ]);
  const changedFields = (["lineup", "organizerName"] as const).filter(
    (field) =>
      JSON.stringify(before.observations[field]?.value) !==
      JSON.stringify(after.observations[field]?.value),
  );
  return { captureMode: input.mode, before, after, changedFields };
}
