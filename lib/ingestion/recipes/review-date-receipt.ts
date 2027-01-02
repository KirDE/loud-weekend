import { isDeepStrictEqual } from "node:util";
import type { DatabaseReader } from "../../database.ts";
import { listValues } from "../../database-values.ts";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { captureTimestamp } from "./capture.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import { decodeRecipeCatalogueContext } from "./catalogue-context.ts";
import { validateStoredRecipeDraft } from "./drafts.ts";
import { readDateReviewEvent } from "./import-event.ts";
import { readSealedProgramDateObservation } from "./program-review-preview.ts";
import { programPairSha256, readProgramSelectionProof } from "./program-selection.ts";
import { dateReviewDecision, dateReviewIntent, projectDateReview } from "./review-date-plan.ts";
import {
  dateApprovalAction,
  matchesRecipeStagingAudit,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
  recipeReviewPublicationKey,
} from "./review-receipt.ts";
import { readSealedRecipeManifest } from "./sealed-replay.ts";

const receiptSchema = z.strictObject({
  version: z.literal(1),
  intent: dateReviewIntent,
  attemptPinId: z.uuidv4(),
  confirmedDateCorrection: z.boolean(),
  eventId: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  completedAt: captureTimestamp,
  reviewedAt: captureTimestamp,
  publicationId: z.string().min(1),
});

/** Read a terminal dates review after rollback or removal of the raw captured body. */
export async function readDateReviewApproval(tx: DatabaseReader, candidateId: string) {
  const { AdminAuditEntry, CatalogPublication, ImporterRecipeCaptureRun } = tx.orm.public;
  const [audit, duplicate] = await AdminAuditEntry.where({
    action: dateApprovalAction,
    target: candidateId,
  })
    .select("id", "actorId", "actorLabel", "metadata")
    .limit(2)
    .all();
  if (!audit) return { status: "missing" as const };
  const invalid = { status: "invalid" as const };
  const receipt = receiptSchema.safeParse(audit.metadata);
  if (duplicate || !receipt.success || !audit.actorId || audit.actorLabel !== "administrator")
    return invalid;
  const {
    intent,
    attemptPinId,
    confirmedDateCorrection,
    completedAt,
    reviewedAt,
    publicationId,
    eventId,
  } = receipt.data;
  if (eventId && audit.actorId !== OPERATOR_ID) return invalid;
  const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
  const lineage = recipeCandidateLineage(candidate);
  if (
    !candidate ||
    !lineage ||
    candidate.publishable ||
    candidate.reviewState !== "PUBLISHED" ||
    candidate.reviewedAt?.toISOString() !== reviewedAt ||
    candidate.publishedAt?.toISOString() !== reviewedAt ||
    candidate.attempt.endedAt.toISOString() > completedAt ||
    completedAt > reviewedAt ||
    candidate.reviewActor !== audit.actorId ||
    lineage.captureId !== intent.captureId ||
    lineage.manifestSha256 !== intent.manifestSha256 ||
    lineage.attemptPinId !== attemptPinId ||
    !(await matchesRecipeStagingAudit(tx, candidateId, lineage))
  )
    return invalid;
  if (
    eventId &&
    (await readDateReviewEvent(tx, {
      kind: "recipe",
      notice: "review",
      profile: "dates",
      eventId,
      sourceId: lineage.sourceId,
      editionId: lineage.editionId,
      generation: lineage.generation,
      attemptId: lineage.attemptPinId,
      candidateId,
      captureId: lineage.captureId,
      manifestSha256: lineage.manifestSha256,
    })) !== completedAt
  )
    return invalid;

  const capture = await ImporterRecipeCaptureRun.where({ id: intent.captureId })
    .select("manifest", "recordedBy")
    .include("draft", (draft) => draft.select("binding", "recipe", "editionId", "revision"))
    .include("pin", (pin) => pin.select("catalogueContext"))
    .first();
  if (!capture?.pin?.catalogueContext || capture.recordedBy !== RECIPE_WORKER_LABEL) return invalid;
  const manifest = readSealedRecipeManifest(capture.manifest, intent.manifestSha256);
  const baseline = decodeRecipeCatalogueContext(capture.pin.catalogueContext, lineage.editionId);
  const observation = readSealedProgramDateObservation(manifest);
  if (
    !manifest ||
    !observation ||
    baseline?.version !== 4 ||
    baseline.year !== candidate.sourceYear ||
    capture.draft!.editionId !== lineage.editionId ||
    capture.draft!.revision !== lineage.revision
  )
    return invalid;

  const { binding, recipe, revision, editionId } = capture.draft!;
  let decoded;
  try {
    decoded = validateStoredRecipeDraft(binding, recipe, revision);
  } catch {
    return invalid;
  }
  const program = { ...decoded, editionId };
  if (
    program.programSha256 !== manifest.programSha256 ||
    programPairSha256(program) !== manifest.pairSha256
  )
    return invalid;
  const selected = await readProgramSelectionProof(
    tx,
    lineage.sourceId,
    program,
    lineage.generation,
  );
  const authority = selected?.authority;
  if (
    !authority ||
    authority.festivalSlug !== candidate.festivalSlug ||
    authority.editionYear !== baseline.year ||
    authority.sourceUrl !== observation.url ||
    candidate.attempt.requestedUrl !== authority.sourceUrl ||
    authority.allowedFields[0] !== "startDate"
  )
    return invalid;

  const plan = projectDateReview(observation, observation.url, baseline);
  if (
    plan.status !== "planned" ||
    plan.changes.length === 0 ||
    plan.observation.observedAt > completedAt ||
    plan.requiresDateCorrection !== confirmedDateCorrection ||
    !isDeepStrictEqual(
      intent,
      dateReviewDecision(
        { ...intent, candidateId },
        { sourceId: lineage.sourceId, attemptPinId, generation: lineage.generation, completedAt },
        baseline,
        plan,
      ),
    )
  )
    return invalid;

  const publication = await CatalogPublication.where({
    sourceId: recipeReviewPublicationKey(candidateId),
  }).first();
  const { changes } = plan;
  if (
    !publication ||
    publication.id !== publicationId ||
    publication.source !== "INGESTION" ||
    publication.editionYear !== baseline.year ||
    publication.festivalSlug !== candidate.festivalSlug ||
    publication.lineupChanged ||
    listValues(publication.affectedArtistIds).length > 0 ||
    !isDeepStrictEqual(
      listValues(publication.fields),
      changes.map(({ field }) => field),
    ) ||
    !isDeepStrictEqual(publication.evidence, {
      intent,
      observation,
      changes,
      confirmedDateCorrection,
    })
  )
    return invalid;

  return {
    status: "approved" as const,
    actorId: audit.actorId,
    auditId: audit.id,
    publicationId,
    attemptPinId,
    programSha256: manifest.programSha256,
    intent,
    observation,
    changes,
    confirmedDateCorrection,
    completedAt,
    reviewedAt,
    ...(eventId && { eventId }),
  };
}
