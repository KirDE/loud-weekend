import { isDeepStrictEqual } from "node:util";
import type { Database } from "../../database.ts";
import { z } from "zod";
import { recipeRegistrationAction } from "../recipes/drafts.ts";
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
  | { operation: "applyProgramRepairEvent"; caseId: string; source: string; verification?: string }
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
    verificationSha256: digest.optional(),
    eventId: digest,
    caseId: z.string().min(1),
  }),
});
const blocked = (reason: string, noReply = false) => ({
  status: "blocked" as const,
  reason,
  ...(noReply && { noReply }),
});

async function readAppliedRepair(database: Database, { sourceId, eventId }: ProgramRepairEvent) {
  const { orm, raw } = database;
  const [record, duplicate] = await orm.public.AdminAuditEntry.where({
    action: recipeSelectionAction,
    actorId: OPERATOR_ID,
    actorLabel: "importer-recipe-operator",
    resourceKey: sourceId,
  })
    .where(({ metadata }) =>
      raw.sql`${metadata}->'programRepair'->>'eventId' = ${eventId}`.returns("pg/bool@1"),
    )
    .select("id", "afterValue", "metadata")
    .limit(2)
    .all();
  if (!record) return null;
  const decision = applied.safeParse(record.afterValue);
  const metadata = repairMetadata.safeParse(record.metadata);
  if (duplicate || !decision.success || !metadata.success)
    throw new RecipeSelectionConflictError("Program repair receipt is inconsistent");
  const { revision, generation, programProof } = decision.data;
  const { caseId, verificationSha256 } = metadata.data.programRepair;
  const subject = verificationSha256 ? "Парсер и верификатор обновлены" : "Парсер обновлён";
  return {
    status: "applied" as const,
    caseId,
    eventId,
    auditId: record.id,
    revision,
    generation,
    programSha256: programProof.programSha256,
    ...(verificationSha256 && { verificationSha256 }),
    terminalMessage: `${subject} в БД до версии ${revision}. Случай ${caseId}, аудит ${record.id}.`,
  };
}

async function findRegisteredReplacement(
  database: Database,
  sourceId: string,
  previous: StoredProgramDraft,
  source: string,
  verification = previous.recipe.verification,
) {
  const { editionId, binding, recipe } = previous;
  const programSha256 = sha256Text(source);
  const { orm, raw } = database;
  const prior = await orm.public.AdminAuditEntry.where({
    action: recipeRegistrationAction,
    resourceKey: sourceId,
    actorId: OPERATOR_ID,
    actorLabel: "importer-recipe-operator",
  })
    .where(({ afterValue }) =>
      raw.sql`${afterValue}->>'programSha256' = ${programSha256}`.returns("pg/bool@1"),
    )
    .orderBy((audit) => audit.createdAt.desc())
    .select("id", "afterValue")
    .limit(8)
    .all();
  for (const audit of prior) {
    const marker = applied.pick({ revision: true }).safeParse(audit.afterValue);
    if (!marker.success || marker.data.revision <= previous.revision) continue;
    const revision = marker.data.revision;
    const saved = await loadApplicableStoredRecipeDraft(database, { sourceId, revision });
    if (
      saved.editionId === editionId &&
      isDeepStrictEqual(saved.binding, binding) &&
      saved.recipe.recipeId === recipe.recipeId &&
      saved.recipe.engine === recipe.engine &&
      saved.recipe.verification === verification &&
      saved.recipe.verificationExecution === recipe.verificationExecution &&
      saved.recipe.revision > recipe.revision &&
      saved.recipe.source === source
    )
      return { revision, auditId: audit.id };
  }
}

export async function registerReplacement(
  database: Database,
  sourceId: string,
  previous: StoredProgramDraft,
  source: string,
  verification = previous.recipe.verification,
) {
  const saved = await findRegisteredReplacement(database, sourceId, previous, source, verification);
  if (saved) return saved;
  const { editionId, binding, recipe } = previous;
  const revisions = database.raw.sql`
    SELECT greatest(max(revision), max(
      CASE WHEN recipe->>'recipeId' = ${recipe.recipeId} THEN (recipe->>'revision')::int END
    )) AS highest FROM "ImporterRecipeDraft" WHERE "sourceId" = ${sourceId}
  `;
  const [{ highest }] = await database.query(
    revisions.returnsRow({ highest: "pg/int4@1" }).build(),
  );
  const revision = highest + 1;
  return registerRecipeDraft(
    database,
    { sourceId, editionId, actorId: OPERATOR_ID, draftRevision: revision },
    binding,
    { ...recipe, revision, source, ...(verification && { verification }) },
  );
}

function matchesSubmission(
  receipt: NonNullable<Awaited<ReturnType<typeof readAppliedRepair>>>,
  {
    caseId,
    source,
    verification,
  }: Extract<RepairCommand, { operation: "applyProgramRepairEvent" }>,
) {
  return (
    receipt.caseId === caseId &&
    receipt.programSha256 === sha256Text(source) &&
    receipt.verificationSha256 ===
      (verification === undefined ? undefined : sha256Text(verification))
  );
}

export async function reviewProgramRepairEvent(database: Database, command: RepairCommand) {
  const { actorId, event, operation } = command;
  const { sourceId, failureAuditId, eventId } = event;
  if (actorId !== OPERATOR_ID)
    throw new RecipeAdministratorRequiredError("Program repairs require the operator");
  if (!(await database.transaction((tx) => readProgramRepairEvent(tx, event))))
    return blocked("eventNotCurrent", true);
  if (
    command.operation === "applyProgramRepairEvent" &&
    (!isRecipeProgramSource(command.source) ||
      (command.verification !== undefined && !isRecipeProgramSource(command.verification)))
  )
    return blocked("invalidReplacement");
  const completed = await readAppliedRepair(database, event);
  if (completed) {
    return operation === "inspectProgramRepairEvent" || matchesSubmission(completed, command)
      ? completed
      : blocked("repairAlreadyApplied", true);
  }
  if (operation === "inspectProgramRepairEvent") {
    const opened = await openProgramRepairCase(database, { actorId, sourceId, failureAuditId });
    if (opened.status === "blocked") return opened;
    const inspected = await readProgramRepairCase(database, {
      actorId,
      sourceId,
      caseId: opened.caseId,
    });
    if (inspected.status === "blocked") return inspected;
    const sample = (item: typeof inspected.healthy) => ({
      sha256: item.documentSha256,
      text: item.body,
      ...(item.sequenceSha256 && {
        sequenceSha256: item.sequenceSha256,
        observedAt: item.observedAt,
      }),
      ...(item.linkedText && { linkedText: item.linkedText }),
      ...(item.requiredHtml && { requiredHtml: item.requiredHtml }),
      ...(item.chainedHtml && { chainedHtml: item.chainedHtml }),
      ...(item.extraDocuments && { extraDocuments: item.extraDocuments }),
    });
    return {
      status: inspected.healthy.extraDocuments
        ? ("readyDocuments" as const)
        : inspected.healthy.chainedHtml
          ? ("readyChain" as const)
          : inspected.followLinkPattern
            ? ("readyFollow" as const)
            : ("ready" as const),
      ...(inspected.entryMaxBytes && { entryMaxBytes: inspected.entryMaxBytes }),
      ...(inspected.requiredMaxBytes && { requiredMaxBytes: inspected.requiredMaxBytes }),
      ...(inspected.followLinkPattern && { followLinkPattern: inspected.followLinkPattern }),
      ...(inspected.ticketSupplement && { ticketSupplement: inspected.ticketSupplement }),
      ...(inspected.pageSequence && { pageSequence: inspected.pageSequence }),
      ...("optionalHtml" in inspected && inspected.optionalHtml === true && { optionalHtml: true }),
      caseId: inspected.caseId,
      eventId,
      originalFailure: inspected.reason,
      sourceUrl: inspected.authority.sourceUrl,
      editionYear: inspected.edition.year,
      generation: inspected.generation,
      revision: inspected.program.revision,
      program: { sha256: inspected.program.sha256, text: inspected.program.source },
      ...(inspected.verification && {
        verification: { sha256: sha256Text(inspected.verification), text: inspected.verification },
      }),
      healthy: sample(inspected.healthy),
      failed: sample(inspected.failed),
    };
  }

  const { caseId, source, verification } = command;
  const context = await readProgramRepairCase(database, { actorId, sourceId, caseId });
  if (context.status === "blocked") return context;
  if (context.failureAuditId !== failureAuditId) return blocked("caseMismatch");
  const previous = await loadApplicableStoredRecipeDraft(database, {
    sourceId,
    revision: context.program.revision,
  });
  if (previous.programSha256 !== context.program.sha256) return blocked("selectionChanged");
  if (previous.recipe.source === source) return blocked("replacementUnchanged");
  if (
    verification !== undefined &&
    (!context.verification || context.verification === verification)
  )
    return blocked("invalidReviewedPageReplacement");
  const verificationSha256 = verification && sha256Text(verification);
  const registered = await registerReplacement(database, sourceId, previous, source, verification);
  const proof = await prepareProgramRepair(database, {
    actorId,
    sourceId,
    caseId,
    revision: registered.revision,
    registrationAuditId: registered.auditId,
    replacementVerificationSha256: verificationSha256,
  });
  if (proof.status === "blocked") {
    // Keep the existing parser-only handoff to joint verification for an unproven pair.
    if (proof.reason === "replacementUnproven" && context.reason !== "resourceLimit") return proof;
    return {
      ...proof,
      replay: {
        eventId,
        caseId,
        festivalSlug: context.authority.festivalSlug,
        editionYear: context.edition.year,
        previousRevision: previous.revision,
        revision: registered.revision,
        originalFailure: context.reason,
        programSha256: sha256Text(source),
        ...(verificationSha256 && { verificationSha256 }),
      },
    };
  }
  try {
    await changeRecipeActivation(database, {
      sourceId,
      actorId,
      expectedGeneration: proof.expectedGeneration,
      target: proof.target,
      reason: "Repair the exact native parser failure",
      programRepair: {
        caseId,
        eventId,
        preparationId: proof.preparationId,
        ...(verificationSha256 && { verificationSha256 }),
      },
    });
  } catch (error) {
    const replay = await readAppliedRepair(database, event);
    if (replay && matchesSubmission(replay, command)) return replay;
    if (!(error instanceof RecipeSelectionConflictError)) throw error;
    // One error class reports both a lost race and a refusal. A case that is still current was refused.
    const current = await readProgramRepairCase(database, { actorId, sourceId, caseId });
    return current.status === "blocked"
      ? blocked("caseNotCurrent")
      : { ...blocked("selectionRefused"), detail: error.message };
  }
  const receipt = await readAppliedRepair(database, event);
  if (!receipt || !matchesSubmission(receipt, command))
    throw new RecipeSelectionConflictError("Program repair applied receipt disappeared");
  return receipt;
}
