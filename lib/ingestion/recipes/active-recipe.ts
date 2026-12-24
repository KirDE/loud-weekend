import { Prisma, type PrismaClient } from "@prisma/client";
import { loadApplicableStoredRecipeDraft, RecipeNotApplicableError } from "./drafts.ts";
import {
  changedEditionFactScope,
  matchesProgramSourceAuthority,
  readProgramSelectionProof,
  readProgramSelectionSource,
} from "./program-selection.ts";

/** One DB snapshot for the selection and its exact, immutable pair. For a claim, lock the pointer until commit. */
export async function readActiveStoredRecipe(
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
  const pair = await loadApplicableStoredRecipeDraft(tx, {
    sourceId,
    revision: selection.revision,
  });
  const active = { sourceId, revision: selection.revision, generation: selection.generation };
  if (pair.kind === "declarative") return { ...pair, ...active };
  const proof = await readProgramSelectionProof(tx, sourceId, pair, selection.generation);
  const source = await readProgramSelectionSource(tx, sourceId, pair);
  if (
    !proof ||
    !source ||
    source.identity.festivalSlug !== proof.authority.festivalSlug ||
    ("authorityAuditId" in proof &&
      !(await matchesProgramSourceAuthority(tx, source, proof.authorityAuditId, proof.authority)))
  ) {
    const changed = proof && source ? changedEditionFactScope(source, proof.authority) : [];
    throw new RecipeNotApplicableError(
      changed.length
        ? `Festival no longer matches the approved recipe scope: ${changed.join(", ")}`
        : "Executable recipe selection has no matching approval",
    );
  }
  return { ...pair, ...active, programAuthority: proof.authority };
}

/** Existing declarative readers cannot consume an executable selection. */
export async function readActiveRecipe(
  tx: Prisma.TransactionClient,
  sourceId: string,
  mode: "preview" | "lease-claim",
) {
  const active = await readActiveStoredRecipe(tx, sourceId, mode);
  if (active?.kind === "program")
    throw new RecipeNotApplicableError(
      "Executable recipe is not available on the declarative path",
    );
  return active;
}

/** Read-only preview; never use this to authorize an acknowledgement. */
export async function pinActiveRecipe(db: PrismaClient, sourceId: string) {
  return db.$transaction((tx) => readActiveRecipe(tx, sourceId, "preview"), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}
