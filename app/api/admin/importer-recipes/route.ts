import { repairResponseJson } from "@/lib/ingestion/program-repair-wire";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { rejectUntrustedOrigin, requireAdminActor } from "@/lib/admin-auth";
import { logAdminFailure } from "@/lib/admin-responses";
import { db } from "@/lib/db";
import { onboardFestival, onboardFestivalInput } from "@/lib/ingestion/festival-onboarding";
import { RECIPE_REQUEST_BYTES } from "@/lib/ingestion/program-budgets";
import { isRecipeProgramSource } from "@/lib/ingestion/recipe-program/protocol";
import { reviewProgramRepairEvent } from "@/lib/ingestion/recipe-program/repair-event";
import { reviewProgramRevision } from "@/lib/ingestion/recipe-program/revision-event";
import { isPrismaSerializationConflict } from "@/lib/prisma-errors";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
  RecipeSelectionConflictError,
  RecipeSelectionInputError,
} from "@/lib/ingestion/recipes/activation";
import { admissionSelectionEvidence } from "@/lib/ingestion/recipes/admission-selection";
import { archiveEpisodeId } from "@/lib/ingestion/recipes/archive-review-episode";
import { archiveEventCase } from "@/lib/ingestion/recipes/archive-event-hold";
import { archiveSelectionEvidence } from "@/lib/ingestion/recipes/archive-selection";
import {
  captureInput,
  captureInputFor,
  pageSequenceCaptures,
  programCaptureInputSchema,
} from "@/lib/ingestion/recipes/capture";
import {
  RecipeAdministratorRequiredError,
  RecipeNotApplicableError,
  recordRecipeSourceAuthority,
  registerRecipeDraft,
  previewRecipeDraft,
  validateStoredRecipeDraft,
} from "@/lib/ingestion/recipes/drafts";
import {
  earlyObservationInput,
  observeRecipeEarly,
  recheckRecipeSource,
  recheckSourceInput,
  scheduleFirstCheck,
  scheduleFirstCheckInput,
} from "@/lib/ingestion/recipes/early-observation";
import {
  admissionReviewEvent,
  candidateWarningDecision,
  dateReviewEvent,
  lineupReviewEvent,
  organizerReviewEvent,
  programCandidateReviewEvent,
  programRepairEvent,
} from "@/lib/ingestion/recipes/import-event";
import { listPendingRecipeCandidates } from "@/lib/ingestion/recipes/pending-candidates";
import {
  approveProgramCandidateReview,
  inspectProgramCandidateReview,
} from "@/lib/ingestion/recipes/program-candidate-review";
import { reviewProgramCandidateHold } from "@/lib/ingestion/recipes/program-candidate-hold";
import {
  requeuePageSequenceRoster,
  reviewProgramRosterEvent,
} from "@/lib/ingestion/recipes/program-roster-review";
import { compareRecipeDrafts } from "@/lib/ingestion/recipes/program-comparison";
import { reviewProgramFactsEvent } from "@/lib/ingestion/recipes/program-facts-review";
import { programSelectionTarget } from "@/lib/ingestion/recipes/program-selection";
import { RecipeReplayError } from "@/lib/ingestion/recipes/replay";
import { reviewArchiveEvent } from "@/lib/ingestion/recipes/review-archive-event";
import {
  approveDateIntervalReview,
  inspectDateIntervalReview,
} from "@/lib/ingestion/recipes/review-date-interval";
import { dateReviewIntent, dateReviewKey } from "@/lib/ingestion/recipes/review-date-plan";
import {
  approveRecipeLineup,
  inspectRecipeLineupIdentities,
  reviewRecipeLineupEvent,
} from "@/lib/ingestion/recipes/review-lineup";
import { lineupEventProofSha256 } from "@/lib/ingestion/recipes/review-lineup-event";
import {
  approveLinkedAdmissionReview,
  inspectLinkedAdmissionReview,
  linkedAdmissionKey,
  reviewLinkedAdmissionEvent,
} from "@/lib/ingestion/recipes/review-linked-admission";
import { linkedAdmissionIntent } from "@/lib/ingestion/recipes/review-linked-admission-plan";
import {
  approveRecipeOrganizer,
  inspectRecipeOrganizerEvent,
} from "@/lib/ingestion/recipes/review-organizer";
import {
  inspectArchiveCase,
  inspectStagedRecipeReview,
} from "@/lib/ingestion/recipes/review-preflight";
import {
  lineupDecisionIntent,
  lineupIdentitySelection,
  organizerApprovalIntent,
  recipeRejectionReason,
  recipeSupersessionIntent,
} from "@/lib/ingestion/recipes/review-receipt";
import { rejectRecipeReview } from "@/lib/ingestion/recipes/review-rejection";
import { supersedeRecipeReview } from "@/lib/ingestion/recipes/review-supersession";
import {
  MAX_DECLARED_DOCUMENT_BYTES,
  MAX_DOCUMENTS,
  recipeRevision as revision,
  RecipeTargetError,
} from "@/lib/ingestion/recipes/schema";
import { inspectRecipeShadow } from "@/lib/ingestion/recipes/shadow";
import { recipeSourceAuthorityReview } from "@/lib/ingestion/recipes/source-authority";
import {
  enableRecipeSource,
  enableSourceInput,
  moveRecipeSource,
  moveSourceInput,
  registerRecipeSource,
  registerSourceInput,
  retireRecipeSource,
  retireSourceInput,
} from "@/lib/ingestion/recipes/source-move";
import { templateKey, templateUse } from "@/lib/ingestion/recipes/template";
import {
  expandRecipeTemplate,
  inspectRecipeTemplate,
  registerRecipeTemplate,
  registerTemplateDraft,
} from "@/lib/ingestion/recipes/template-store";
import {
  recordSourceMaintenance,
  sourceMaintenanceInput,
} from "@/lib/ingestion/source-maintenance";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const captures = z.array(captureInput).min(1).max(MAX_DOCUMENTS);
const previewCaptures = z.union([
  z.array(programCaptureInputSchema).min(1).max(MAX_DOCUMENTS),
  pageSequenceCaptures,
]);
const selection = {
  sourceId: id,
  expectedGeneration: z.int().min(0).max(2147483646),
  replacesSelectionAuditId: id.optional(),
  reviewedPageRepairCaseId: id.optional(),
  reason: z.string().max(300),
  target: z
    .union([
      z.strictObject({
        revision,
        captures,
        admissionEvidence: admissionSelectionEvidence.optional(),
      }),
      z.strictObject({
        revision,
        captures: z.array(captureInputFor(MAX_DECLARED_DOCUMENT_BYTES)).length(1),
        archiveEvidence: archiveSelectionEvidence,
      }),
      programSelectionTarget,
    ])
    .nullable(),
};
const pair = { binding: z.unknown(), recipe: z.unknown(), draftRevision: revision.optional() };
const revisionEvent = z.union([programCandidateReviewEvent, programRepairEvent]);
const input = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("validate"), ...pair }),
  z
    .strictObject({
      operation: z.literal("register"),
      sourceId: id,
      editionId: id,
      draftRevision: revision.optional(),
      binding: z.unknown().optional(),
      recipe: z.unknown().optional(),
      template: templateUse.optional(),
    })
    // Either a complete pair or a template that produces it.
    .refine(({ binding, recipe, template }) =>
      [binding, recipe].every((part) => (part === undefined) === Boolean(template)),
    ),
  z.strictObject({
    operation: z.literal("registerTemplate"),
    ...templateKey,
    definition: z.unknown(),
    reason: registerSourceInput.shape.reason,
  }),
  z.strictObject({
    operation: z.literal("expandTemplate"),
    sourceId: id,
    editionId: id,
    draftRevision: revision,
    template: templateUse,
  }),
  z.strictObject({ operation: z.literal("inspectTemplate"), ...templateKey }),
  z.strictObject({
    operation: z.literal("recordSourceAuthority"),
    sourceId: id,
    revision,
    review: recipeSourceAuthorityReview,
  }),
  z.strictObject({
    operation: z.literal("preview"),
    sourceId: id,
    revision,
    captures: previewCaptures,
  }),
  z.strictObject({ operation: z.literal("shadow"), sourceId: id, revision }),
  earlyObservationInput,
  recheckSourceInput,
  scheduleFirstCheckInput,
  moveSourceInput,
  retireSourceInput,
  enableSourceInput,
  registerSourceInput,
  sourceMaintenanceInput,
  onboardFestivalInput,
  z.strictObject({
    operation: z.literal("compare"),
    sourceId: id,
    revisions: z.strictObject({ before: revision, after: revision }),
    input: z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("shared"), captures: previewCaptures }),
      z.strictObject({
        mode: z.literal("per-revision"),
        before: previewCaptures,
        after: previewCaptures,
      }),
      z.strictObject({ mode: z.literal("retained"), captureId: id }),
    ]),
  }),
  z.strictObject({ operation: z.literal("selection"), sourceId: id }),
  z.strictObject({ operation: z.literal("select"), ...selection }),
  z.strictObject({ operation: z.literal("selectionReceipt"), ...selection }),
  z.strictObject({ operation: z.literal("pending"), sourceId: id }),
  z.strictObject({ operation: z.literal("candidate"), candidateId: id }),
  z.strictObject({ operation: z.literal("archiveCase"), sourceId: id, eventId: archiveEpisodeId }),
  z.strictObject({ operation: z.literal("inspectArchiveEvent"), case: archiveEventCase }),
  z.strictObject({
    operation: z.literal("holdArchiveEvent"),
    case: archiveEventCase,
    proofSha256: archiveEpisodeId,
  }),
  z.strictObject({ operation: z.literal("identities"), artistIds: lineupIdentitySelection }),
  z.strictObject({
    operation: z.literal("inspectLinkedAdmission"),
    candidateId: id,
    ...linkedAdmissionKey.shape,
  }),
  z.strictObject({
    operation: z.literal("approveLinkedAdmission"),
    candidateId: id,
    intent: linkedAdmissionIntent,
    confirmDateCorrection: z.boolean(),
  }),
  z.strictObject({
    operation: z.literal("inspectDateInterval"),
    candidateId: id,
    ...dateReviewKey.shape,
  }),
  z.strictObject({
    operation: z.literal("approveDateInterval"),
    candidateId: id,
    intent: dateReviewIntent,
    confirmDateCorrection: z.boolean(),
  }),
  z.strictObject({
    operation: z.literal("inspectProgramCandidate"),
    candidateId: id,
    ...dateReviewKey.shape,
  }),
  z.strictObject({
    operation: z.literal("approveProgramCandidate"),
    candidateId: id,
    intent: dateReviewIntent,
    confirmDateCorrection: z.boolean(),
  }),
  z.strictObject({
    operation: z.literal("inspectProgramCandidateEvent"),
    event: programCandidateReviewEvent,
  }),
  z.strictObject({
    operation: z.literal("holdProgramCandidateEvent"),
    event: programCandidateReviewEvent.extend({ decision: candidateWarningDecision }),
    decisionSha256: dateReviewIntent.shape.decisionSha256,
  }),
  z.strictObject({
    operation: z.literal("approveProgramCandidateEvent"),
    event: programCandidateReviewEvent,
    decisionSha256: dateReviewIntent.shape.decisionSha256,
    confirmDateCorrection: z.boolean(),
  }),
  z.strictObject({
    operation: z.literal("approveProgramCampingEvent"),
    event: programCandidateReviewEvent.extend({ decision: z.literal("camping") }),
    decisionSha256: dateReviewIntent.shape.decisionSha256,
  }),
  z.strictObject({
    operation: z.literal("approveProgramFactsEvent"),
    event: programCandidateReviewEvent.extend({ decision: z.literal("editionFacts") }),
    decisionSha256: dateReviewIntent.shape.decisionSha256,
  }),
  z.strictObject({
    operation: z.literal("approveProgramRosterEvent"),
    event: programCandidateReviewEvent.extend({
      decision: z.enum(["rosterAdditions", "pageRosterAdditions"]),
    }),
    decisionSha256: dateReviewIntent.shape.decisionSha256,
  }),
  z.strictObject({
    operation: z.literal("requeuePageSequenceRoster"),
    event: programCandidateReviewEvent.extend({ decision: z.literal("completeCandidateHold") }),
    holdAuditId: id,
  }),
  z.strictObject({ operation: z.literal("inspectDateEvent"), event: dateReviewEvent }),
  z.strictObject({
    operation: z.literal("approveDateEvent"),
    event: dateReviewEvent,
    decisionSha256: dateReviewIntent.shape.decisionSha256,
    confirmDateCorrection: z.boolean(),
  }),
  z.strictObject({
    operation: z.literal("approveOrganizer"),
    candidateId: id,
    intent: organizerApprovalIntent,
  }),
  z.strictObject({ operation: z.literal("inspectOrganizerEvent"), event: organizerReviewEvent }),
  z.strictObject({
    operation: z.literal("approveOrganizerEvent"),
    event: organizerReviewEvent,
    intent: organizerApprovalIntent,
  }),
  z.strictObject({
    operation: z.literal("approveLineup"),
    candidateId: id,
    intent: lineupDecisionIntent,
  }),
  z.strictObject({ operation: z.literal("inspectLineupEvent"), event: lineupReviewEvent }),
  z.strictObject({
    operation: z.literal("approveLineupEvent"),
    event: lineupReviewEvent,
    proofSha256: lineupEventProofSha256,
  }),
  z.strictObject({
    operation: z.literal("inspectProgramRepairEvent"),
    event: programRepairEvent,
  }),
  z.strictObject({
    operation: z.literal("applyProgramRepairEvent"),
    event: programRepairEvent,
    caseId: id,
    source: z.string().refine(isRecipeProgramSource),
    verification: z.string().refine(isRecipeProgramSource).optional(),
  }),
  z.strictObject({ operation: z.literal("inspectProgramRevision"), event: revisionEvent }),
  z.strictObject({
    operation: z.literal("applyProgramRevision"),
    event: revisionEvent,
    caseSha256: dateReviewIntent.shape.decisionSha256,
    source: z.string().refine(isRecipeProgramSource),
    verification: z.string().refine(isRecipeProgramSource).optional(),
  }),
  z.strictObject({ operation: z.literal("inspectAdmissionEvent"), event: admissionReviewEvent }),
  z.strictObject({
    operation: z.literal("approveAdmissionEvent"),
    event: admissionReviewEvent,
    decisionSha256: linkedAdmissionIntent.shape.decisionSha256,
  }),
  z.strictObject({
    operation: z.literal("holdAdmissionEvent"),
    event: admissionReviewEvent,
    decisionSha256: linkedAdmissionIntent.shape.decisionSha256,
  }),
  z.strictObject({
    operation: z.literal("reject"),
    candidateId: id,
    captureId: id,
    manifestSha256: organizerApprovalIntent.shape.manifestSha256,
    reason: recipeRejectionReason,
  }),
  z.strictObject({
    operation: z.literal("supersede"),
    candidateId: id,
    intent: recipeSupersessionIntent,
  }),
]);

// This caps the encoded JSON envelope independently of per-document parser limits.
const ordinaryRequestBytes = 5 * 1024 * 1024;

function reply(payload: unknown, status = 200) {
  return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

async function parse(request: Request) {
  if (!request.body) return { error: reply({ error: "Invalid recipe request." }, 400) };
  const reader = request.body.getReader();
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > RECIPE_REQUEST_BYTES) {
        void reader.cancel().catch(() => undefined);
        return { error: reply({ error: "Recipe request is too large." }, 413) };
      }
      chunks.push(value);
    }
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    const parsed = input.safeParse(value);
    if (
      size > ordinaryRequestBytes &&
      (!parsed.success ||
        ![
          "preview",
          "select",
          "selectionReceipt",
          "applyProgramRepairEvent",
          "applyProgramRevision",
          "register",
          "registerTemplate",
          "validate",
        ].includes(parsed.data.operation))
    )
      return { error: reply({ error: "Recipe request is too large." }, 413) };
    if (parsed.success) return { data: parsed.data };
  } catch {
    // Invalid UTF-8/JSON or an incomplete stream. Never echo capture bytes.
  } finally {
    reader.releaseLock();
  }
  return { error: reply({ error: "Invalid recipe request." }, 400) };
}

async function execute(command: z.infer<typeof input>, actorId: string): Promise<Response> {
  switch (command.operation) {
    case "validate": {
      const { revision } = validateStoredRecipeDraft(
        command.binding,
        command.recipe,
        command.draftRevision,
      );
      return reply({ revision });
    }
    case "register": {
      const { template, binding, recipe, ...draft } = command;
      const registered = template
        ? await registerTemplateDraft(db, { ...draft, template }, actorId)
        : await registerRecipeDraft(db, { ...draft, actorId }, binding, recipe);
      return reply(registered, 201);
    }
    case "registerTemplate":
      return reply(await registerRecipeTemplate(db, command, actorId), 201);
    case "expandTemplate":
      return reply(await expandRecipeTemplate(db, command, actorId));
    case "inspectTemplate":
      return reply(await inspectRecipeTemplate(db, command, actorId));
    case "recordSourceAuthority":
      return reply(await recordRecipeSourceAuthority(db, { ...command, actorId }), 201);
    case "preview":
      return reply(
        await previewRecipeDraft(
          db,
          { sourceId: command.sourceId, revision: command.revision },
          command.captures,
        ),
      );
    case "shadow":
      return reply(await inspectRecipeShadow(db, { ...command, actorId }));
    case "recheckSource":
      return reply(await recheckRecipeSource(db, command, actorId));
    case "scheduleFirstCheck":
      return reply(await scheduleFirstCheck(db, command, actorId));
    case "moveSource":
      return reply(await moveRecipeSource(db, command, actorId));
    case "retireSource":
      return reply(await retireRecipeSource(db, command, actorId));
    case "enableSource":
      return reply(await enableRecipeSource(db, command, actorId));
    case "registerSource":
      return reply(await registerRecipeSource(db, command, actorId));
    case "recordMaintenance":
      return reply(await recordSourceMaintenance(db, command, actorId), 201);
    case "onboardFestival": {
      const result = await onboardFestival(db, command, actorId);
      return reply(result, result.status === "refused" ? 409 : 200);
    }
    case "observeEarly": {
      const result = await observeRecipeEarly(db, command, actorId);
      return reply(
        result,
        result.status === "running" ? 202 : result.status === "blocked" ? 409 : 200,
      );
    }
    case "compare":
      return reply(await compareRecipeDrafts(db, { ...command, actorId }));
    case "selection": {
      const source = await db.festivalSource.findUnique({
        where: { id: command.sourceId },
        select: {
          editionId: true,
          recipeActivation: { select: { revision: true, generation: true } },
        },
      });
      return source
        ? reply({
            editionId: source.editionId,
            selection: source.recipeActivation ?? { revision: null, generation: 0 },
          })
        : reply({ error: "Source not found." }, 404);
    }
    case "select":
      return reply(await changeRecipeActivation(db, { ...command, actorId }));
    case "selectionReceipt":
      return reply({ receipt: await findRecipeActivationReceipt(db, { ...command, actorId }) });
    case "pending":
      return reply({
        candidates: await listPendingRecipeCandidates(db, { ...command, actorId }),
      });
    case "candidate": {
      const result = await inspectStagedRecipeReview(db, { ...command, actorId });
      return reply(result, result.status === "notFound" ? 404 : 200);
    }
    case "archiveCase": {
      const result = await inspectArchiveCase(db, { ...command, actorId });
      return reply(result, result.status === "notFound" ? 404 : 200);
    }
    case "inspectArchiveEvent":
    case "holdArchiveEvent":
      return decision(await reviewArchiveEvent(db, { ...command, actorId }));
    case "identities":
      return reply(await inspectRecipeLineupIdentities(db, actorId, command.artistIds));
    case "inspectLinkedAdmission":
      return decision(await inspectLinkedAdmissionReview(db, { ...command, actorId }));
    case "approveLinkedAdmission":
      return decision(await approveLinkedAdmissionReview(db, { ...command, actorId }));
    case "inspectDateInterval":
      return decision(await inspectDateIntervalReview(db, { ...command, actorId }));
    case "approveDateInterval":
      return decision(await approveDateIntervalReview(db, { ...command, actorId }));
    case "inspectProgramCandidate":
      return decision(await inspectProgramCandidateReview(db, { ...command, actorId }));
    case "approveProgramCandidate":
      return decision(await approveProgramCandidateReview(db, { ...command, actorId }));
    case "holdProgramCandidateEvent":
      return decision(await reviewProgramCandidateHold(db, { ...command, actorId }));
    case "inspectProgramCandidateEvent": {
      const { event } = command;
      if (event.decision === "camping" || event.decision === "editionFacts")
        return decision(await reviewProgramFactsEvent(db, { event, actorId }));
      if (event.decision === "rosterAdditions" || event.decision === "pageRosterAdditions")
        return decision(await reviewProgramRosterEvent(db, { event, actorId }));
      if (event.decision)
        return decision(await reviewProgramCandidateHold(db, { ...command, actorId }));
      const { candidateId, captureId, manifestSha256 } = event;
      return decision(
        await inspectProgramCandidateReview(
          db,
          {
            actorId,
            candidateId,
            captureId,
            manifestSha256,
          },
          event,
        ),
      );
    }
    case "approveProgramCampingEvent":
    case "approveProgramFactsEvent":
      return decision(await reviewProgramFactsEvent(db, { ...command, actorId }));
    case "requeuePageSequenceRoster":
      return decision(await requeuePageSequenceRoster(db, { ...command, actorId }));
    case "approveProgramRosterEvent":
      return decision(await reviewProgramRosterEvent(db, { ...command, actorId }));
    case "approveProgramCandidateEvent": {
      const { event, decisionSha256, confirmDateCorrection } = command;
      const { candidateId, captureId, manifestSha256 } = event;
      return decision(
        await approveProgramCandidateReview(db, {
          actorId,
          candidateId,
          intent: { captureId, manifestSha256, decisionSha256 },
          confirmDateCorrection,
          event,
        }),
      );
    }
    case "inspectDateEvent": {
      const { event } = command;
      const { candidateId, captureId, manifestSha256 } = event;
      return decision(
        await inspectDateIntervalReview(
          db,
          { actorId, candidateId, captureId, manifestSha256 },
          event,
        ),
      );
    }
    case "approveDateEvent": {
      const { event, decisionSha256, confirmDateCorrection } = command;
      const { candidateId, captureId, manifestSha256 } = event;
      return decision(
        await approveDateIntervalReview(db, {
          actorId,
          candidateId,
          intent: { captureId, manifestSha256, decisionSha256 },
          confirmDateCorrection,
          event,
        }),
      );
    }
    case "approveOrganizer":
      return decision(
        await approveRecipeOrganizer(db, {
          ...command.intent,
          candidateId: command.candidateId,
          actorId,
        }),
      );
    case "inspectOrganizerEvent":
      return decision(await inspectRecipeOrganizerEvent(db, { event: command.event, actorId }));
    case "approveOrganizerEvent":
      return decision(
        await approveRecipeOrganizer(
          db,
          { ...command.intent, candidateId: command.event.candidateId, actorId },
          command.event,
        ),
      );
    case "approveLineup":
      return decision(
        await approveRecipeLineup(db, {
          ...command.intent,
          candidateId: command.candidateId,
          actorId,
        }),
      );
    case "inspectLineupEvent":
    case "approveLineupEvent":
      return decision(await reviewRecipeLineupEvent(db, { ...command, actorId }));
    case "inspectProgramRevision":
    case "inspectProgramRepairEvent": {
      const result =
        command.operation === "inspectProgramRevision"
          ? await reviewProgramRevision(db, { ...command, actorId })
          : await reviewProgramRepairEvent(db, { ...command, actorId });
      return new Response(repairResponseJson(result), {
        status: result.status === "blocked" ? 409 : 200,
        headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
      });
    }
    case "applyProgramRevision":
      return decision(await reviewProgramRevision(db, { ...command, actorId }));
    case "applyProgramRepairEvent":
      return decision(await reviewProgramRepairEvent(db, { ...command, actorId }));
    case "inspectAdmissionEvent":
    case "approveAdmissionEvent":
    case "holdAdmissionEvent":
      return decision(await reviewLinkedAdmissionEvent(db, { ...command, actorId }));
    case "reject":
      return decision(await rejectRecipeReview(db, { ...command, actorId }));
    case "supersede":
      return decision(await supersedeRecipeReview(db, { ...command, actorId }));
  }
}

function decision(result: { status: string }) {
  return reply(result, result.status === "blocked" ? 409 : 200);
}

/** Quote only errors with fixed sentences. Other messages can contain captures or stored values. */
function refusalDetail(error: unknown) {
  if (isPrismaSerializationConflict(error))
    return "A concurrent change stopped this request. Check the current state and repeat it";
  return error instanceof RecipeSelectionConflictError ||
    error instanceof RecipeSelectionInputError ||
    error instanceof RecipeNotApplicableError ||
    error instanceof RecipeTargetError
    ? error.message
    : undefined;
}

export async function POST(request: Request) {
  if (rejectUntrustedOrigin(request)) return reply({ error: "Untrusted request origin." }, 403);
  const auth = await requireAdminActor(["ADMIN"]);
  if (auth.response) {
    return reply({ error: "Administrator session required." }, auth.response.status);
  }

  const parsed = await parse(request);
  if (parsed.error) return parsed.error;
  try {
    return await execute(parsed.data, auth.actor.id);
  } catch (error) {
    if (error instanceof RecipeAdministratorRequiredError) {
      return reply({ error: "Administrator session required." }, 403);
    }
    if (
      error instanceof z.ZodError ||
      error instanceof RecipeTargetError ||
      error instanceof RecipeReplayError ||
      error instanceof RecipeSelectionInputError
    ) {
      return reply(
        { error: "Invalid recipe or capture evidence.", detail: refusalDetail(error) },
        422,
      );
    }
    if (
      error instanceof RecipeNotApplicableError ||
      error instanceof RecipeSelectionConflictError ||
      isPrismaSerializationConflict(error) ||
      (error instanceof Prisma.PrismaClientKnownRequestError &&
        ["P2002", "P2025"].includes(error.code))
    ) {
      return reply(
        { error: "Recipe state does not match this request.", detail: refusalDetail(error) },
        409,
      );
    }
    logAdminFailure(error, `recipe.${parsed.data.operation}`);
    return reply({ error: "Recipe operation failed." }, 500);
  }
}
