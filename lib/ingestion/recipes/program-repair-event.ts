import { and } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { isImportedEdition } from "../../catalog/new-edition.ts";
import type { DatabaseReader } from "../../database.ts";
import type { readActiveStoredRecipe } from "./active-recipe.ts";
import {
  decodeRecipeCapturePayload,
  programBodyCount,
  RECIPE_WORKER_LABEL,
} from "./capture-store.ts";
import { decodeRecipeCatalogueContext } from "./catalogue-context.ts";
import { programCaptureInput, validNativeProgramCount } from "./program-captures.ts";
import { verifyProgramDocuments } from "./program-review-preview.ts";
import { MAX_DOCUMENTS } from "./schema.ts";
import { readSealedRecipeManifest, verifyRetainedProgramCaptures } from "./sealed-replay.ts";

export const nativeProgramFailureAction = "ingestion.recipe.program-failed";
const failure = z.strictObject({
  attemptPinId: z.uuidv4(),
  generation: z.int().positive(),
  revision: z.int().positive(),
  captureId: z.uuidv4(),
  reason: z.string().min(1).max(80),
});

export async function readProgramFailureAudit(
  tx: DatabaseReader,
  { sourceId, failureAuditId }: { sourceId: string; failureAuditId: string },
) {
  const audit = await tx.orm.public.AdminAuditEntry.where({
    id: failureAuditId,
    action: nativeProgramFailureAction,
    resourceKey: sourceId,
    actorId: null,
    actorLabel: RECIPE_WORKER_LABEL,
  })
    .select("metadata", "createdAt")
    .first();
  const parsed = failure.safeParse(audit?.metadata);
  return audit && parsed.success ? { ...parsed.data, createdAt: audit.createdAt } : null;
}

type ActiveProgram = NonNullable<Awaited<ReturnType<typeof readActiveStoredRecipe>>>;

/** Readiness has no administrator, lease, case-writing or source-acquisition capability. */
export async function programRepairFailureIsCurrent(
  tx: DatabaseReader,
  selection: ActiveProgram,
  {
    attemptId,
    failureAuditId,
    completedAt,
  }: {
    attemptId: string;
    failureAuditId: string;
    completedAt: string;
  },
  now: Date,
) {
  const { sourceId, revision, generation, editionId, programAuthority } = selection;
  const completed = new Date(completedAt);
  if (completed > now) return false;
  const { FestivalSource, ImporterRecipeCaptureBody, ImporterRecipeCaptureRun, RecipeAttemptPin } =
    tx.orm.public;
  const source = await FestivalSource.where({
    id: sourceId,
    editionId,
    url: programAuthority.sourceUrl,
    festivalSlug: programAuthority.festivalSlug,
    editionYear: programAuthority.editionYear,
    enabled: true,
    updatedAt: completed,
    lastAttemptAt: completed,
    lastError: "parser_error",
    leaseOwner: null,
    leaseExpiresAt: null,
    leaseRecipeAttemptId: null,
    leaseRecipeRevision: null,
    leaseRecipeGeneration: null,
    reviewPinId: null,
  })
    .where((row) =>
      and(
        row.configurationBackfilledAt.isNotNull(),
        row.edition.some(isImportedEdition),
        row.failureStartedAt.lte(completed),
        row.consecutiveFailures.gt(0),
      ),
    )
    .select("lastSuccessAt")
    .first();
  if (!source) return false;
  const audit = await readProgramFailureAudit(tx, { sourceId, failureAuditId });
  if (
    !audit ||
    audit.attemptPinId !== attemptId ||
    audit.revision !== revision ||
    audit.generation !== generation ||
    audit.createdAt.getTime() !== completed.getTime()
  )
    return false;

  const [latest, prior] = await RecipeAttemptPin.where({ sourceId })
    .orderBy([(pin) => pin.claimedAt.desc(), (pin) => pin.id.desc()])
    .limit(2)
    .select("id", "claimedAt", "catalogueContext")
    .all();
  if (
    !latest ||
    latest.id !== attemptId ||
    latest.claimedAt > completed ||
    (source.lastSuccessAt && source.lastSuccessAt >= latest.claimedAt) ||
    latest.claimedAt.getTime() === prior?.claimedAt.getTime()
  )
    return false;

  const capture = await ImporterRecipeCaptureRun.where({
    id: audit.captureId,
    sourceId,
    revision,
    pinId: attemptId,
    recordedBy: RECIPE_WORKER_LABEL,
  })
    .where((run) =>
      and(
        run.recordedAt.lte(completed),
        run.recordedAt.gte(latest.claimedAt),
        run.expiresAt.gt(now),
        run.stagedAttempt.none(),
      ),
    )
    .select("id", "manifest", "manifestSha256", "expiresAt")
    .first();
  if (!capture) return false;
  const bodies = await ImporterRecipeCaptureBody.where({ runId: capture.id })
    .limit(MAX_DOCUMENTS + 1)
    .select("position", "body")
    .all();
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  // Packed sequences share physical slots. The decoder validates the exact slots and body boundaries.
  if (
    !manifest ||
    !manifest.programResult ||
    !validNativeProgramCount(selection.binding, manifest.documents.length) ||
    programBodyCount(manifest) !== bodies.length
  )
    return false;
  const [{ url, format }] = manifest.documents;
  if (
    url !== programAuthority.sourceUrl ||
    format !== "html" ||
    manifest.documents.some(
      (item) => item.observedAt > completedAt || item.observedAt < latest.claimedAt.toISOString(),
    ) ||
    manifest.expiresAt !== capture.expiresAt.toISOString()
  )
    return false;
  const payload = decodeRecipeCapturePayload(manifest, bodies);
  if (!payload) return false;
  const { binding, recipe, programSha256 } = selection;
  const verified = await verifyRetainedProgramCaptures(
    binding,
    recipe,
    capture.manifestSha256,
    manifest,
    payload.captures,
    now.toISOString(),
    payload.programPayload,
  );
  if (
    verified.status !== "verified" ||
    verified.programSha256 !== programSha256 ||
    !verified.programResult ||
    verified.programOutcome?.status !== "failed" ||
    verified.programOutcome.reason !== audit.reason
  )
    return false;
  const result = verified.programResult;
  if (result.status === "failed") return result.reason === audit.reason;
  const input = programCaptureInput(binding, verified.captures, verified.chainProof);
  const evidence = verifyProgramDocuments(
    result.value,
    input.documents,
    programAuthority,
    decodeRecipeCatalogueContext(latest.catalogueContext, editionId),
    binding,
    verified.verificationResult,
  );
  return evidence.status === "blocked" && evidence.reason === audit.reason;
}
