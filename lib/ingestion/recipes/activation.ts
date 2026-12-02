import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { loadApplicableRecipeDraft, requireRecipeAdministrator, type Captures } from "./drafts.ts";
import { replayRecipe } from "./replay.ts";
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENTS } from "./schema.ts";

const selectionAction = "importer.recipe.selection.changed";

type ActivationTarget = { revision: number; captures: Captures } | null;

type ActivationChange = {
  sourceId: string;
  actorId: string;
  reason: string;
  expectedGeneration: number;
  target: ActivationTarget;
};

function activationIntent(change: ActivationChange) {
  if (
    !Number.isSafeInteger(change.expectedGeneration) ||
    change.expectedGeneration < 0 ||
    (change.target && (!Number.isSafeInteger(change.target.revision) || change.target.revision < 1))
  ) {
    throw new Error("Invalid recipe activation generation or revision");
  }
  const reason = typeof change.reason === "string" ? change.reason.trim() : "";
  if (!reason || reason.length > 300 || /\p{Cc}/u.test(reason)) {
    throw new Error("Recipe activation requires a concise audit reason");
  }
  const captures = change.target?.captures ?? [];
  if (captures.length > MAX_DOCUMENTS) throw new Error("Unexpected captured document count");
  const evidence = captures.map(({ url, format, observedAt, body }) => {
    if (
      typeof body !== "string" ||
      Buffer.byteLength(body) > MAX_DOCUMENT_BYTES ||
      typeof url !== "string" ||
      url.length > 2048 ||
      !["html", "json"].includes(format) ||
      typeof observedAt !== "string" ||
      observedAt.length !== 24
    ) {
      throw new Error("Invalid captured document");
    }
    return JSON.stringify([
      url,
      format,
      observedAt,
      createHash("sha256").update(body, "utf16le").digest("hex"),
    ]);
  });
  const intent = [
    "recipe-selection-v1",
    change.sourceId,
    change.actorId,
    change.expectedGeneration,
    change.target?.revision ?? null,
    reason,
    evidence.sort(),
  ];
  return { reason, digest: createHash("sha256").update(JSON.stringify(intent)).digest("hex") };
}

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

      const { reason, digest } = activationIntent(change);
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
          action: selectionAction,
          resourceKey: change.sourceId,
          beforeValue: {
            revision: current?.revision ?? null,
            generation: current?.generation ?? 0,
          },
          afterValue: { revision, generation, editionId, documents },
          metadata: { reason, selectionIntentV1: digest },
        },
      });
      return next;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/** Reconcile a lost response against the original audit, never the active pointer. */
export async function findRecipeActivationReceipt(db: PrismaClient, change: ActivationChange) {
  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, change.actorId);
      const { digest } = activationIntent(change);
      const matches = await tx.adminAuditEntry.findMany({
        where: {
          actorId: change.actorId,
          action: selectionAction,
          resourceKey: change.sourceId,
          metadata: { path: ["selectionIntentV1"], equals: digest },
        },
        select: { id: true, createdAt: true },
        take: 2,
      });
      if (matches.length > 1) throw new Error("Ambiguous recipe activation receipt");
      const receipt = matches[0];
      return receipt
        ? {
            ...receipt,
            sourceId: change.sourceId,
            revision: change.target?.revision ?? null,
            generation: change.expectedGeneration + 1,
          }
        : null;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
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
