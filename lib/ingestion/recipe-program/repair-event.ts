import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { changeRecipeActivation, RecipeSelectionConflictError } from "../recipes/activation.ts";
import { sha256Text } from "../recipes/capture.ts";
import {
  loadApplicableStoredRecipeDraft,
  RecipeAdministratorRequiredError,
  registerRecipeDraft,
} from "../recipes/drafts.ts";
import { readProgramRepairEvent, type ProgramRepairEvent } from "../recipes/import-event.ts";
import { recipeSelectionAction, type StoredProgramDraft } from "../recipes/program-selection.ts";
import { isRecipeProgramSource } from "./protocol.ts";
import { openProgramRepairCase, readProgramRepairCase } from "./repair-case.ts";
import { prepareProgramRepair } from "./repair-proposal.ts";

type RepairCommand = { actorId: string; event: ProgramRepairEvent } & (
  | { operation: "inspectProgramRepairEvent" }
  | { operation: "applyProgramRepairEvent"; caseId: string; source: string }
);

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const applied = z.object({
  revision: z.int().positive(),
  generation: z.int().positive(),
  programProof: z.object({ programSha256: digest }),
});
const repairMetadata = z.object({
  programRepair: z.object({
    preparationId: z.string().min(1),
    eventId: digest,
    caseId: z.string().min(1),
  }),
});
const blocked = (reason: string, noReply = false) => ({
  status: "blocked" as const,
  reason,
  ...(noReply && { noReply }),
});

async function readAppliedRepair(db: PrismaClient, { sourceId, eventId }: ProgramRepairEvent) {
  const [record, duplicate] = await db.adminAuditEntry.findMany({
    where: {
      action: recipeSelectionAction,
      actorId: OPERATOR_ID,
      actorLabel: "importer-recipe-operator",
      resourceKey: sourceId,
      metadata: { path: ["programRepair", "eventId"], equals: eventId },
    },
    select: { id: true, afterValue: true, metadata: true },
    take: 2,
  });
  if (!record) return null;
  const decision = applied.safeParse(record.afterValue);
  const metadata = repairMetadata.safeParse(record.metadata);
  if (duplicate || !decision.success || !metadata.success)
    throw new RecipeSelectionConflictError("Program repair receipt is inconsistent");
  const { revision, generation, programProof } = decision.data;
  const { caseId } = metadata.data.programRepair;
  return {
    status: "applied" as const,
    caseId,
    eventId,
    auditId: record.id,
    revision,
    generation,
    programSha256: programProof.programSha256,
    terminalMessage: `Парсер обновлён в БД до версии ${revision}. Случай ${caseId}, аудит ${record.id}.`,
  };
}

async function registerReplacement(
  db: PrismaClient,
  sourceId: string,
  previous: StoredProgramDraft,
  source: string,
) {
  const { editionId, binding, recipe } = previous;
  const programSha256 = sha256Text(source);
  const prior = await db.adminAuditEntry.findMany({
    where: {
      action: "importer.recipe.draft.registered",
      resourceKey: sourceId,
      actorId: OPERATOR_ID,
      actorLabel: "importer-recipe-operator",
      afterValue: { path: ["programSha256"], equals: programSha256 },
    },
    select: { id: true, afterValue: true },
    orderBy: { createdAt: "desc" },
    take: 8,
  });
  for (const audit of prior) {
    const marker = applied.pick({ revision: true }).safeParse(audit.afterValue);
    if (!marker.success || marker.data.revision <= previous.revision) continue;
    const revision = marker.data.revision;
    const saved = await loadApplicableStoredRecipeDraft(db, { sourceId, revision });
    if (
      saved.kind === "program" &&
      saved.editionId === editionId &&
      isDeepStrictEqual(saved.binding, binding) &&
      saved.recipe.recipeId === recipe.recipeId &&
      saved.recipe.engine === recipe.engine &&
      saved.recipe.verification === recipe.verification &&
      saved.recipe.verificationExecution === recipe.verificationExecution &&
      saved.recipe.revision > recipe.revision &&
      saved.recipe.source === source
    )
      return { revision, auditId: audit.id };
  }
  const [{ highest }] = await db.$queryRaw<[{ highest: number }]>`
    SELECT greatest(max(revision), max(
      CASE WHEN recipe->>'recipeId' = ${recipe.recipeId} THEN (recipe->>'revision')::int END
    )) AS highest FROM "ImporterRecipeDraft" WHERE "sourceId" = ${sourceId}
  `;
  const revision = highest + 1;
  const registered = await registerRecipeDraft(
    db,
    { sourceId, editionId, actorId: OPERATOR_ID, draftRevision: revision },
    binding,
    { ...recipe, revision, source },
  );
  if (!("auditId" in registered))
    throw new RecipeSelectionConflictError("Program repair registration is incomplete");
  return registered;
}

export async function reviewProgramRepairEvent(db: PrismaClient, command: RepairCommand) {
  const { actorId, event, operation } = command;
  const { sourceId, failureAuditId, eventId } = event;
  if (actorId !== OPERATOR_ID)
    throw new RecipeAdministratorRequiredError("Program repairs require the operator");
  if (!(await db.$transaction((tx) => readProgramRepairEvent(tx, event))))
    return blocked("eventNotCurrent", true);
  const completed = await readAppliedRepair(db, event);
  if (completed) {
    return operation === "inspectProgramRepairEvent" ||
      (completed.caseId === command.caseId &&
        completed.programSha256 === sha256Text(command.source))
      ? completed
      : blocked("repairAlreadyApplied", true);
  }
  if (operation === "inspectProgramRepairEvent") {
    const opened = await openProgramRepairCase(db, { actorId, sourceId, failureAuditId });
    if (opened.status === "blocked") return opened;
    const inspected = await readProgramRepairCase(db, { actorId, sourceId, caseId: opened.caseId });
    if (inspected.status === "blocked") return inspected;
    return {
      status: inspected.healthy.extraDocuments
        ? ("readyDocuments" as const)
        : inspected.healthy.chainedHtml
          ? ("readyChain" as const)
          : inspected.followLinkPattern
            ? ("readyFollow" as const)
            : ("ready" as const),
      ...(inspected.followLinkPattern && { followLinkPattern: inspected.followLinkPattern }),
      ...(inspected.ticketSupplement && { ticketSupplement: inspected.ticketSupplement }),
      ...("optionalHtml" in inspected && inspected.optionalHtml === true && { optionalHtml: true }),
      caseId: inspected.caseId,
      eventId,
      sourceUrl: inspected.authority.sourceUrl,
      editionYear: inspected.edition.year,
      generation: inspected.generation,
      revision: inspected.program.revision,
      program: { sha256: inspected.program.sha256, text: inspected.program.source },
      healthy: {
        sha256: inspected.healthy.documentSha256,
        text: inspected.healthy.body,
        ...(inspected.healthy.linkedText && { linkedText: inspected.healthy.linkedText }),
        ...(inspected.healthy.requiredHtml && { requiredHtml: inspected.healthy.requiredHtml }),
        ...(inspected.healthy.chainedHtml && { chainedHtml: inspected.healthy.chainedHtml }),
        ...(inspected.healthy.extraDocuments && {
          extraDocuments: inspected.healthy.extraDocuments,
        }),
      },
      failed: {
        sha256: inspected.failed.documentSha256,
        text: inspected.failed.body,
        ...(inspected.failed.linkedText && { linkedText: inspected.failed.linkedText }),
        ...(inspected.failed.requiredHtml && { requiredHtml: inspected.failed.requiredHtml }),
        ...(inspected.failed.chainedHtml && { chainedHtml: inspected.failed.chainedHtml }),
        ...(inspected.failed.extraDocuments && { extraDocuments: inspected.failed.extraDocuments }),
      },
    };
  }

  const { caseId, source } = command;
  if (!isRecipeProgramSource(source)) return blocked("invalidReplacement");
  const context = await readProgramRepairCase(db, { actorId, sourceId, caseId });
  if (context.status === "blocked") return context;
  if (context.failureAuditId !== failureAuditId) return blocked("caseMismatch");
  const previous = await loadApplicableStoredRecipeDraft(db, {
    sourceId,
    revision: context.program.revision,
  });
  if (previous.kind !== "program" || previous.programSha256 !== context.program.sha256)
    return blocked("selectionChanged");
  if (previous.recipe.source === source) return blocked("replacementUnchanged");
  const registered = await registerReplacement(db, sourceId, previous, source);
  const proof = await prepareProgramRepair(db, {
    actorId,
    sourceId,
    caseId,
    revision: registered.revision,
    registrationAuditId: registered.auditId,
  });
  if (proof.status === "blocked") return proof;
  try {
    await changeRecipeActivation(db, {
      sourceId,
      actorId,
      expectedGeneration: proof.expectedGeneration,
      target: proof.target,
      reason: "Repair the exact native parser failure",
      programRepair: { caseId, eventId, preparationId: proof.preparationId },
    });
  } catch (error) {
    const replay = await readAppliedRepair(db, event);
    if (replay?.caseId === caseId && replay.programSha256 === sha256Text(source)) return replay;
    if (error instanceof RecipeSelectionConflictError) return blocked("caseNotCurrent");
    throw error;
  }
  const receipt = await readAppliedRepair(db, event);
  if (!receipt || receipt.caseId !== caseId || receipt.programSha256 !== sha256Text(source))
    throw new RecipeSelectionConflictError("Program repair applied receipt disappeared");
  return receipt;
}
