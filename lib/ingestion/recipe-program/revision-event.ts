import type { PrismaClient } from "@prisma/client";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { jsonDigest } from "../recipes/json-digest.ts";
import { changeRecipeActivation, RecipeSelectionConflictError } from "../recipes/activation.ts";
import { MAX_RECIPE_CAPTURE_RETENTION_MS, sha256Text } from "../recipes/capture.ts";
import {
  loadApplicableStoredRecipeDraft,
  RecipeAdministratorRequiredError,
} from "../recipes/drafts.ts";
import { scheduleFirstCheck } from "../recipes/early-observation.ts";
import { programCaptureInput } from "../recipes/program-captures.ts";
import {
  programAuthorityReceipt,
  programSelectionTarget,
  recipeSelectionAction,
} from "../recipes/program-selection.ts";
import { prepareProgramCaptureSet } from "../recipes/sealed-replay.ts";
import { boundCapturedProgramResult, isRecipeProgramSource } from "./protocol.ts";
import { repairBlocked, repairTransaction, verifyRepairResult } from "./repair-case.ts";
import { registerReplacement } from "./repair-event.ts";
import { replacementSourceAuthority, reviewedReplacementAuthority } from "./repair-proposal.ts";
import { factsMissingFromPages } from "./replacement-facts.ts";
import {
  programRevisionAction,
  readProgramRevisionCase,
  revisedAuthority,
  revisionActorLabel,
  revisionTargetSha256,
  type ProgramRevisionCase,
  type ProgramRevisionEvent,
} from "./revision-case.ts";
import { runStoredProgram } from "./stored-verification.ts";
import { replacementUnproven } from "./unproven-detail.ts";
import { databaseOf } from "../../database.ts";

/** Stop an agent and a changing page from replacing each other's recipe without end. */
const MAX_DAILY_REVISIONS = 4;
const reason = "Correct the parser from its reviewed observation";

type RevisionCommand = { actorId: string; event: ProgramRevisionEvent } & (
  | { operation: "inspectProgramRevision" }
  | {
      operation: "applyProgramRevision";
      caseSha256: string;
      source: string;
      verification?: string;
    }
);
type Submission = Extract<RevisionCommand, { operation: "applyProgramRevision" }>;

async function readAppliedRevision(db: PrismaClient, { sourceId, eventId }: ProgramRevisionEvent) {
  const record = await db.adminAuditEntry.findFirst({
    where: {
      action: recipeSelectionAction,
      actorId: OPERATOR_ID,
      actorLabel: revisionActorLabel,
      resourceKey: sourceId,
      metadata: { path: ["programRevision", "eventId"], equals: eventId },
    },
    select: { id: true, afterValue: true, metadata: true },
  });
  if (!record) return null;
  const { revision, generation, editionId } = record.afterValue as {
    revision: number;
    generation: number;
    editionId: string;
  };
  const { programRevision } = record.metadata as { programRevision: { submissionSha256: string } };
  return { auditId: record.id, revision, generation, editionId, ...programRevision };
}

const submissionSha256 = ({ caseSha256, source, verification }: Submission) =>
  jsonDigest({ caseSha256, source, verification: verification ?? null });

function candidateFacts(value: unknown) {
  const candidate = (value as { candidate?: Record<string, unknown> } | null)?.candidate ?? {};
  const names = [candidate.lineup, candidate.headliners].flatMap((list) =>
    Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : [],
  );
  const dates = [candidate.startDate, candidate.endDate].filter(
    (date): date is string => typeof date === "string",
  );
  const hasWarnings = Array.isArray(candidate.warnings) && candidate.warnings.length > 0;
  return { names, dates, ticketStatus: candidate.ticketStatus, hasWarnings };
}

/** A parser reads facts from the page. New program text must not carry the facts itself. */
export function writesFactsIntoCode(output: unknown, before: string, after: string) {
  const { names, dates } = candidateFacts(output);
  const written = (text: string) => after.includes(text) && !before.includes(text);
  const quoted = (text: string) => ['"', "'", "`"].some((mark) => written(mark + text + mark));
  return (
    dates.some(written) ||
    names.some(quoted) ||
    names.filter((name) => name.length > 3 && written(name)).length > 1
  );
}

function inspection(current: ProgramRevisionCase) {
  const { event, draft, authority, capture, baseline } = current;
  const { recipe, binding } = draft;
  const document = (text: string) => ({ sha256: sha256Text(text), text });
  const input = programCaptureInput(binding, capture.captures, capture.chainProof);
  return {
    status: "readyRevision" as const,
    eventId: event.eventId,
    caseSha256: current.caseSha256,
    reason: current.reason,
    sourceUrl: authority.sourceUrl,
    festivalSlug: authority.festivalSlug,
    editionYear: authority.editionYear,
    revision: draft.revision,
    generation: current.generation,
    program: document(recipe.source),
    ...(recipe.verification && { verification: document(recipe.verification) }),
    observation: document(
      JSON.stringify(
        {
          scope: {
            allowedFields: authority.allowedFields,
            evidenceAuthority: authority.evidenceAuthority,
          },
          result: capture.programResult,
          verification: capture.verificationResult ?? null,
          catalogue: baseline,
        },
        null,
        2,
      ),
    ),
    documents: input.documents.map(({ stepId, url, format, observedAt, body }) => ({
      role: stepId,
      url,
      format,
      observedAt,
      ...document(body),
    })),
  };
}

async function prepareRevision(db: PrismaClient, command: Submission) {
  const { actorId, event, source } = command;
  const { sourceId } = event;
  const current = await repairTransaction(db, (tx) => readProgramRevisionCase(tx, command));
  if (current.status === "blocked") return current;
  if (current.caseSha256 !== command.caseSha256) return repairBlocked("caseChanged");
  const { draft, capture, baseline, authority } = current;
  const verification = command.verification ?? draft.recipe.verification;
  if (command.verification !== undefined && !draft.recipe.verification)
    return repairBlocked("unsupportedScope");
  if (source === draft.recipe.source && verification === draft.recipe.verification)
    return repairBlocked("replacementUnchanged");
  const recent = await db.adminAuditEntry.count({
    where: {
      action: programRevisionAction,
      resourceKey: sourceId,
      createdAt: { gt: new Date(Date.now() - 86_400_000) },
    },
  });
  if (recent >= MAX_DAILY_REVISIONS) return repairBlocked("revisionLimitReached");

  // Run outside the source lock. The selection repeats this proof before it changes the pointer.
  const input = programCaptureInput(draft.binding, capture.captures, capture.chainProof);
  const pair = { ...draft.recipe, source, ...(verification && { verification }) };
  const raw = await runStoredProgram({ binding: draft.binding, recipe: pair }, input);
  const { result, verification: proof } = boundCapturedProgramResult(raw.result, raw.verification);
  if (result.status !== "parsed")
    return { ...repairBlocked("replacementExecutionFailed"), failure: result.reason };
  const code = (recipe: typeof pair) => recipe.source + "\n" + (recipe.verification ?? "");
  if (writesFactsIntoCode(result.value, code(draft.recipe), code(pair)))
    return repairBlocked("factsWrittenIntoCode");
  const registered = await registerReplacement(db, sourceId, draft, source, verification);
  const { revision } = registered;
  // These limits belong to this event. The reviewer can decide the registered pair with replaceRecipe.
  const undecided = (reason: string, fields: string[] = []) => ({
    ...repairBlocked(reason),
    detail: [...fields, `revision ${revision} is registered for replaceRecipe`].join(", "),
  });
  // Only an already reviewed pair may fill missing optional admission on a held page sequence.
  const prior = candidateFacts(
    capture.programResult.status === "parsed" && capture.programResult.value,
  );
  const { ticketStatus, hasWarnings } = candidateFacts(result.value);
  const needsAdmissionReview =
    command.verification !== undefined &&
    ticketStatus !== undefined &&
    ticketStatus !== prior.ticketStatus &&
    !("tickets" in baseline && baseline.tickets.ticketStatus.toLowerCase() === ticketStatus);
  const complete = authority.evidenceAuthority.storedVerification?.completeCandidate;
  if (
    needsAdmissionReview &&
    (event.profile !== "candidate" ||
      event.decision !== "completeCandidateHold" ||
      !complete?.pageSequence ||
      complete.requiredFields.includes("ticketStatus") ||
      !current.scopeApproval.review.fields.includes("ordinaryAdmission") ||
      prior.ticketStatus !== undefined ||
      !prior.hasWarnings ||
      hasWarnings)
  )
    return undecided("admissionClaimUnproven");

  const missing =
    command.verification === undefined
      ? []
      : factsMissingFromPages(result.value, input.documents, draft.binding, baseline);
  if (missing.length) return undecided("factsNotOnPage", missing);
  const replacement = await loadApplicableStoredRecipeDraft(databaseOf(db), { sourceId, revision });
  const scope = revisedAuthority(current, replacement);
  const checked = verifyRepairResult(replacement, { ...capture, baseline }, result, scope, proof);
  if (checked.status !== "verified")
    return {
      ...replacementUnproven(result.value, proof, scope),
      ...("reason" in checked && { failure: checked.reason }),
    };

  // A verified capture is kept one day longer than a selection may rely on it.
  const observed = capture.captures.map(({ observedAt }) => Date.parse(observedAt));
  const expiresAt = new Date(
    Math.min(capture.expiresAt.getTime(), Math.min(...observed) + MAX_RECIPE_CAPTURE_RETENTION_MS),
  ).toISOString();
  const acquisition = capture.documents.map((document) => document.acquisition);
  const sealed = prepareProgramCaptureSet(
    replacement.binding,
    replacement.recipe,
    capture.captures,
    expiresAt,
    acquisition,
    undefined,
    capture.chainProof,
  );
  return repairTransaction(db, async (tx) => {
    const locked = await readProgramRevisionCase(tx, command);
    if (locked.status === "blocked") return locked;
    if (locked.caseSha256 !== command.caseSha256) return repairBlocked("caseChanged");
    let authorityAuditId;
    if (needsAdmissionReview) {
      // Never derive this authority from the old pair or accept the submitting operator's own audit.
      const approval = await reviewedReplacementAuthority(
        tx,
        sourceId,
        replacement,
        locked.scopeApproval,
      );
      if (!approval || approval.actorId === actorId) return undecided("admissionClaimUnproven");
      authorityAuditId = approval.id;
    } else {
      authorityAuditId = await replacementSourceAuthority(
        tx,
        { sourceId, scopeApproval: locked.scopeApproval },
        replacement,
        actorId,
      );
    }
    if (!authorityAuditId) return repairBlocked("unsupportedScope");
    const {
      sourceUrl: _url,
      festivalSlug: _slug,
      editionYear: _year,
      ...evidenceScope
    } = programAuthorityReceipt(scope);
    const target = programSelectionTarget.parse({
      revision,
      captures: sealed.captures,
      programEvidence: {
        version: 1,
        registrationAuditId: registered.auditId,
        authorityAuditId,
        acquisition,
        expiresAt,
        programSha256: replacement.programSha256,
        manifestSha256: sealed.sha256,
        baselineSha256: jsonDigest(baseline),
        outputSha256: jsonDigest(result.value),
        ...evidenceScope,
      },
    });
    const { id: preparationId } = await tx.adminAuditEntry.create({
      data: {
        actorId,
        actorLabel: revisionActorLabel,
        action: programRevisionAction,
        resourceKey: sourceId,
        target: event.eventId,
        afterValue: {
          caseSha256: command.caseSha256,
          targetSha256: revisionTargetSha256(target),
          previousRevision: draft.revision,
          revision,
        },
        metadata: { event },
      },
      select: { id: true },
    });
    return {
      status: "prepared" as const,
      preparationId,
      target,
      expectedGeneration: current.generation,
      festivalSlug: authority.festivalSlug,
    };
  });
}

/** Let the reviewer of one observation correct the stored parser that produced it. */
export async function reviewProgramRevision(db: PrismaClient, command: RevisionCommand) {
  const { actorId, event, operation } = command;
  if (actorId !== OPERATOR_ID)
    throw new RecipeAdministratorRequiredError("Program revisions require the operator");
  const { sourceId, eventId } = event;
  const receipt = async () => {
    const applied = await readAppliedRevision(db, event);
    if (!applied) return null;
    if (
      operation === "applyProgramRevision" &&
      applied.submissionSha256 !== submissionSha256(command)
    )
      return { ...repairBlocked("revisionAlreadyApplied"), noReply: true as const };
    const { auditId, revision, generation, editionId } = applied;
    // The recipe is active either way. Without an early slot the ordinary schedule checks it.
    const scheduled = await scheduleFirstCheck(
      db,
      { operation: "scheduleFirstCheck", sourceId, editionId, revision, generation, reason },
      actorId,
    ).then(
      () => true,
      (error: unknown) => {
        if (error instanceof RecipeSelectionConflictError) return false;
        throw error;
      },
    );
    return {
      status: "applied" as const,
      eventId,
      auditId,
      revision,
      generation,
      terminalMessage:
        `Парсер в БД исправлен, версия ${revision}, аудит ${auditId}. ` +
        (scheduled ? "Новая проверка источника запланирована." : "Проверка пройдёт по расписанию."),
    };
  };
  const previous = await receipt();
  if (previous) return previous;
  if (operation === "inspectProgramRevision") {
    const current = await repairTransaction(db, (tx) => readProgramRevisionCase(tx, command));
    return current.status === "blocked" ? current : inspection(current);
  }
  if (
    !isRecipeProgramSource(command.source) ||
    (command.verification !== undefined && !isRecipeProgramSource(command.verification))
  )
    return repairBlocked("invalidReplacement");
  const prepared = await prepareRevision(db, command);
  if (prepared.status === "blocked") return prepared;
  const { target, expectedGeneration, preparationId } = prepared;
  try {
    await changeRecipeActivation(db, {
      sourceId,
      actorId,
      expectedGeneration,
      target,
      reason,
      programRevision: { eventId, preparationId, submissionSha256: submissionSha256(command) },
    });
  } catch (error) {
    if (!(error instanceof RecipeSelectionConflictError)) throw error;
    return (await receipt()) ?? { ...repairBlocked("selectionRefused"), detail: error.message };
  }
  const applied = await receipt();
  if (!applied) throw new RecipeSelectionConflictError("Program revision receipt disappeared");
  return applied;
}
