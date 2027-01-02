import type { PrismaClient } from "@prisma/client";
import { runRecipeProgram } from "../../lib/ingestion/recipe-program/runner.ts";
import { changeRecipeActivation } from "../../lib/ingestion/recipes/activation.ts";
import { sha256Text, type Capture } from "../../lib/ingestion/recipes/capture.ts";
import { storeApprovedProgramControl } from "../../lib/ingestion/recipes/capture-store.ts";
import { readRecipeCatalogueContext } from "../../lib/ingestion/recipes/catalogue-context.ts";
import {
  loadApplicableStoredRecipeDraft,
  registerRecipeDraft,
} from "../../lib/ingestion/recipes/drafts.ts";
import { jsonDigest } from "../../lib/ingestion/recipes/json-digest.ts";
import { programCaptureInput } from "../../lib/ingestion/recipes/program-captures.ts";
import {
  prepareProgramSelection,
  programCatalogueVersion,
  programSelectionReceiptKey,
  readProgramCardWitness,
  readProgramSelectionSource,
  recipeSelectionAction,
  type ProgramSelectionEvidence,
} from "../../lib/ingestion/recipes/program-selection.ts";
import {
  recipeBinding,
  recipeProgram,
  type RecipeBinding,
} from "../../lib/ingestion/recipes/schema.ts";
import { prepareProgramCaptureSet } from "../../lib/ingestion/recipes/sealed-replay.ts";
import { within } from "../../lib/transaction-bridge.ts";
import { databaseOf } from "../../lib/database.ts";

type RecipeProgram = ReturnType<typeof recipeProgram.parse>;
type Scope = { sourceId: string; editionId: string; actorId: string };
/** `draftRevision` numbers the pair when it differs from the revision of the program. */
type Draft = { binding: unknown; recipe: unknown; draftRevision?: number };
type Change = Scope & {
  reason: string;
  expectedGeneration: number;
  target: {
    revision: number;
    captures: readonly Capture[];
    programEvidence: ProgramSelectionEvidence;
  };
};
type Authority =
  | { artistPathPrefix: string; continuationText: string }
  | { cardWitness: { revision: number; pairSha256: string } }
  | {
      profile: "candidate";
      allowedFields: [];
      evidenceAuthority: { archiveOnly: true };
      authorityAuditId: string;
    };

/**
 * Store the selection that a line-up authority starts from. The control plane accepts such a program only
 * after another one with the same authority, so the first approval of a source is a fixture.
 */
export function storeFirstLineupSelection(db: PrismaClient, change: Change) {
  const { sourceId, editionId, actorId, reason, expectedGeneration, target } = change;
  const { revision, captures, programEvidence } = target;
  return db.$transaction(async (tx) => {
    const reader = await within(tx);
    const draft = await loadApplicableStoredRecipeDraft(reader, { sourceId, revision });
    const source = await readProgramSelectionSource(reader, sourceId, draft);
    if (!source) throw new Error("The fixture source does not match its draft");
    const now = new Date().toISOString();
    const proof = await prepareProgramSelection(
      draft,
      programEvidence,
      source.identity,
      captures,
      await readRecipeCatalogueContext(await within(tx), editionId, 3),
      now,
      "cardWitness" in programEvidence
        ? await readProgramCardWitness(reader, sourceId, draft, programEvidence.cardWitness)
        : undefined,
    );
    if (proof.status === "blocked") throw new Error(proof.reason);
    const control = await storeApprovedProgramControl(
      await within(tx),
      { sourceId, draft, actorId },
      captures,
      programEvidence.acquisition,
      now,
    );
    const selected = { revision, generation: expectedGeneration + 1 };
    const activation = await tx.importerRecipeActivation.upsert({
      where: { sourceId, generation: expectedGeneration },
      create: { sourceId, ...selected },
      update: selected,
    });
    await tx.adminAuditEntry.create({
      data: {
        actorId,
        actorLabel: "importer-recipe-operator",
        action: recipeSelectionAction,
        resourceKey: sourceId,
        beforeValue: { revision: null, generation: expectedGeneration },
        afterValue: {
          ...selected,
          editionId,
          documents: proof.documents,
          programProof: {
            ...proof.programProof,
            controlCapture: { ...control, expiresAt: control.expiresAt.toISOString() },
          },
        },
        metadata: { reason, [programSelectionReceiptKey]: jsonDigest(change) },
      },
    });
    return activation;
  });
}

/** The registration audit of this draft, which a repeated selection of the same revision reuses. */
export async function registerOnce(
  db: PrismaClient,
  scope: Scope,
  { binding, recipe, draftRevision }: Draft & { binding: RecipeBinding; recipe: RecipeProgram },
) {
  const revision = draftRevision ?? recipe.revision;
  const registered = await db.adminAuditEntry.findFirst({
    where: {
      action: "importer.recipe.draft.registered",
      resourceKey: scope.sourceId,
      afterValue: { path: ["revision"], equals: revision },
    },
    select: { id: true },
  });
  if (registered) return registered.id;
  const pair = { ...scope, draftRevision: revision };
  return (await registerRecipeDraft(databaseOf(db), pair, binding, recipe)).auditId;
}

/** Register a program and return its own output on `body` as the evidence of a selection. */
export async function programTarget(
  db: PrismaClient,
  scope: Scope,
  draft: Draft,
  body: string,
  authority: Authority,
): Promise<Change["target"]> {
  const binding = recipeBinding.parse(draft.binding);
  const recipe = recipeProgram.parse(draft.recipe);
  const registrationAuditId = await registerOnce(db, scope, { ...draft, binding, recipe });
  const url = binding.origin + binding.entryPath;
  const observedAt = new Date(Date.now() - 1000).toISOString();
  const captures = [{ url, body, format: "html" as const, observedAt }];
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const acquisition: ProgramSelectionEvidence["acquisition"] = [
    { requestedUrl: url, finalUrl: url, status: 200, redirects: [], contentType: "text/html" },
  ];
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const result = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
  if (result.status !== "parsed") throw new Error("The fixture program rejected its page");
  const approved = { allowedFields: ["lineup"], ...authority } as ProgramSelectionEvidence;
  const version = programCatalogueVersion(approved);
  return {
    revision: draft.draftRevision ?? recipe.revision,
    captures,
    programEvidence: {
      ...approved,
      version: 1,
      acquisition,
      expiresAt,
      registrationAuditId,
      programSha256: sealed.manifest.programSha256,
      manifestSha256: sealed.sha256,
      baselineSha256: jsonDigest(
        await readRecipeCatalogueContext(databaseOf(db), scope.editionId, version),
      ),
      outputSha256: jsonDigest(result.value),
    } as ProgramSelectionEvidence,
  };
}

/** Select a program with its own output on `body` as the reviewed evidence. */
export async function selectProgram(
  db: PrismaClient,
  scope: Scope,
  draft: Draft,
  body: string,
  authority: Authority,
) {
  const target = await programTarget(db, scope, draft, body, authority);
  const { sourceId } = scope;
  const current = await db.importerRecipeActivation.findUnique({ where: { sourceId } });
  const change = {
    ...scope,
    reason: "Select the fixture program",
    expectedGeneration: current?.generation ?? 0,
    target,
  };
  return current?.revision || "authorityAuditId" in authority
    ? changeRecipeActivation(databaseOf(db), change)
    : storeFirstLineupSelection(db, change);
}

/** Store a retired draft as history left it and return the reference of its card locators. */
export async function storeRetiredCardDraft(
  db: PrismaClient,
  { sourceId, editionId }: Scope,
  bindingInput: unknown,
  recipe: { revision: number },
) {
  const binding = recipeBinding.parse(bindingInput);
  const { revision } = recipe;
  await db.importerRecipeDraft.create({
    data: { sourceId, editionId, revision, binding, recipe },
  });
  return { revision, pairSha256: sha256Text(JSON.stringify({ binding, recipe })) };
}
