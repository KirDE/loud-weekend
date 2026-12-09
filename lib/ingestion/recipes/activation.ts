import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { readRecipeCatalogueContext } from "./catalogue-context.ts";
import { loadApplicableRecipeDraft, requireRecipeAdministrator, type Captures } from "./drafts.ts";
import { replayRecipe } from "./replay.ts";
import { verifyScopedLineupInterval } from "./review-lineup-scope.ts";
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENTS, scopedLineupProfile } from "./schema.ts";

export class RecipeSelectionConflictError extends Error {}
export class RecipeSelectionInputError extends Error {}

const selectionAction = "importer.recipe.selection.changed";

type ActivationTarget = { revision: number; captures: Captures } | null;

type ActivationChange = {
  sourceId: string;
  actorId: string;
  reason: string;
  expectedGeneration: number;
  target: ActivationTarget;
};

function prepareActivationIntent(input: ActivationChange) {
  const { sourceId, actorId, expectedGeneration, reason: rawReason, target } = input;
  const revision = target?.revision ?? null;
  if (
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0 ||
    (target && (revision == null || !Number.isSafeInteger(revision) || revision < 1))
  ) {
    throw new RecipeSelectionInputError("Invalid recipe activation generation or revision");
  }
  const reason = typeof rawReason === "string" ? rawReason.trim() : "";
  if (!reason || reason.length > 300 || /\p{Cc}/u.test(reason)) {
    throw new RecipeSelectionInputError("Recipe activation requires a concise audit reason");
  }
  const submitted = target?.captures ?? [];
  if (submitted.length > MAX_DOCUMENTS)
    throw new RecipeSelectionInputError("Unexpected captured document count");
  const captures = submitted.map(({ url, format, observedAt, body }) => {
    if (
      typeof body !== "string" ||
      Buffer.byteLength(body) > MAX_DOCUMENT_BYTES ||
      typeof url !== "string" ||
      url.length > 2048 ||
      !["html", "json"].includes(format) ||
      typeof observedAt !== "string" ||
      observedAt.length !== 24
    ) {
      throw new RecipeSelectionInputError("Invalid captured document");
    }
    return { url, format, observedAt, body };
  });
  const evidence = captures.map(({ url, format, observedAt, body }) =>
    JSON.stringify([
      url,
      format,
      observedAt,
      createHash("sha256").update(body, "utf16le").digest("hex"),
    ]),
  );
  const intent = [
    "recipe-selection-v1",
    sourceId,
    actorId,
    expectedGeneration,
    revision,
    reason,
    evidence.sort(),
  ];
  return {
    sourceId,
    actorId,
    expectedGeneration,
    revision,
    captures,
    reason,
    digest: createHash("sha256").update(JSON.stringify(intent)).digest("hex"),
  };
}

/** Internal control plane only; selecting a revision does not schedule an import. */
export async function changeRecipeActivation(db: PrismaClient, input: ActivationChange) {
  const intent = prepareActivationIntent(input);
  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, intent.actorId);
      const where = { sourceId: intent.sourceId };
      const current = await tx.importerRecipeActivation.findUnique({ where });
      if ((current?.generation ?? 0) !== intent.expectedGeneration)
        throw new RecipeSelectionConflictError("Recipe activation has changed");
      const { revision } = intent;
      if ((current?.revision ?? null) === revision)
        throw new RecipeSelectionConflictError("Recipe activation is unchanged");

      let editionId: string | null = null;
      let documents: Prisma.InputJsonValue = [];
      let scopedLineup:
        | {
            editionId: string;
            year: number;
            entryUrl: string;
            observation: ReturnType<typeof replayRecipe>["observations"]["lineup"];
          }
        | undefined;
      if (revision !== null) {
        const pair = await loadApplicableRecipeDraft(tx, {
          ...where,
          revision,
        });
        if (pair.recipe.linkedAdmission)
          throw new RecipeSelectionConflictError(
            "Linked admission requires verified publication effects",
          );
        editionId = pair.editionId;
        const checkedAt = Date.now();
        const replay = replayRecipe(pair.binding, pair.recipe, intent.captures);
        if (replay.documents.some((document) => Date.parse(document.observedAt) > checkedAt)) {
          throw new RecipeSelectionInputError(
            "Recipe evidence cannot be observed after activation",
          );
        }
        documents = replay.documents;
        if (scopedLineupProfile(pair.recipe.steps[0])) {
          scopedLineup = {
            editionId: pair.editionId,
            year: pair.binding.editionYear,
            entryUrl: pair.binding.origin + pair.binding.entryPath,
            observation: replay.observations.lineup,
          };
        }
      }

      const generation = intent.expectedGeneration + 1;
      const next = current
        ? await tx.importerRecipeActivation.update({
            where: { ...where, generation: current.generation },
            data: { revision, generation },
          })
        : await tx.importerRecipeActivation.create({ data: { ...where, revision, generation } });

      // Write the same row that every native claim locks. This creates a version
      // barrier for repeatable-read claims, including the first selection (there
      // is no existing activation row to lock). Preserve all operational fields.
      const fenced = await tx.$executeRaw`
        UPDATE "FestivalSource"
        SET "legacyReviewAfter" = greatest(clock_timestamp() AT TIME ZONE 'UTC', "lastAttemptAt")
        WHERE id = ${intent.sourceId}
          AND (${revision}::int IS NULL OR "leaseRecipeRevision" IS NOT NULL
            OR "leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
      `;
      if (fenced !== 1)
        throw new RecipeSelectionConflictError(
          "Recipe selection cannot replace a live legacy lease",
        );

      let lineupInterval: Prisma.InputJsonValue | undefined;
      if (scopedLineup) {
        // Confirm dates after locking selection and source in the native claim order.
        // A failure here rolls back the pointer and the source version barrier.
        const [edition] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "FestivalEdition"
          WHERE id = ${scopedLineup.editionId} AND "recordState" = 'CURRENT' AND year = ${scopedLineup.year}
          FOR SHARE
        `;
        if (!edition) throw new RecipeSelectionConflictError("Recipe edition is not current");
        const currentEdition = await readRecipeCatalogueContext(tx, edition.id, 3);
        const interval = verifyScopedLineupInterval(
          scopedLineup.observation,
          scopedLineup.entryUrl,
          currentEdition,
        );
        if (interval.status === "blocked") throw new RecipeSelectionConflictError(interval.reason);
        lineupInterval = interval.interval;
      }

      await tx.adminAuditEntry.create({
        data: {
          actorId: intent.actorId,
          actorLabel: "importer-recipe-operator",
          action: selectionAction,
          resourceKey: intent.sourceId,
          beforeValue: {
            revision: current?.revision ?? null,
            generation: current?.generation ?? 0,
          },
          afterValue: {
            revision,
            generation,
            editionId,
            documents,
            ...(lineupInterval && { lineupInterval }),
          },
          metadata: { reason: intent.reason, selectionIntentV1: intent.digest },
        },
      });
      return next;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/** Reconcile a lost response against the original audit, never the active pointer. */
export async function findRecipeActivationReceipt(db: PrismaClient, input: ActivationChange) {
  const intent = prepareActivationIntent(input);
  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, intent.actorId);
      const matches = await tx.adminAuditEntry.findMany({
        where: {
          actorId: intent.actorId,
          action: selectionAction,
          resourceKey: intent.sourceId,
          metadata: { path: ["selectionIntentV1"], equals: intent.digest },
        },
        select: { id: true, createdAt: true },
        take: 2,
      });
      if (matches.length > 1) throw new Error("Ambiguous recipe activation receipt");
      const receipt = matches[0];
      return receipt
        ? {
            ...receipt,
            sourceId: intent.sourceId,
            revision: intent.revision,
            generation: intent.expectedGeneration + 1,
          }
        : null;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** One DB snapshot for the selection and its exact, immutable pair. For a claim, lock the pointer until commit. */
export async function readActiveRecipe(
  tx: Prisma.TransactionClient,
  sourceId: string,
  mode: "preview" | "lease-claim",
) {
  const selection =
    mode === "lease-claim"
      ? (
          await tx.$queryRaw<Array<{ revision: number | null; generation: number }>>`
        SELECT "revision", "generation" FROM "ImporterRecipeActivation"
        WHERE "sourceId" = ${sourceId} FOR SHARE
      `
        )[0]
      : await tx.importerRecipeActivation.findUnique({ where: { sourceId } });
  if (selection?.revision == null) return null;
  const pair = await loadApplicableRecipeDraft(tx, { sourceId, revision: selection.revision });
  return { ...pair, sourceId, revision: selection.revision, generation: selection.generation };
}

/** Read-only preview; never use this to authorize an acknowledgement. */
export async function pinActiveRecipe(db: PrismaClient, sourceId: string) {
  return db.$transaction((tx) => readActiveRecipe(tx, sourceId, "preview"), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}
