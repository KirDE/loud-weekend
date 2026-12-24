import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { importedEditionWhere } from "../../catalog/new-edition.ts";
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
  tx: Prisma.TransactionClient,
  { sourceId, failureAuditId }: { sourceId: string; failureAuditId: string },
) {
  const audit = await tx.adminAuditEntry.findUnique({
    where: {
      id: failureAuditId,
      action: nativeProgramFailureAction,
      resourceKey: sourceId,
      actorId: null,
      actorLabel: RECIPE_WORKER_LABEL,
    },
    select: { metadata: true, createdAt: true },
  });
  const parsed = failure.safeParse(audit?.metadata);
  return audit && parsed.success ? { ...parsed.data, createdAt: audit.createdAt } : null;
}

type ActiveProgram = Extract<
  Awaited<ReturnType<typeof readActiveStoredRecipe>>,
  { kind: "program" }
>;

/** Readiness has no administrator, lease, case-writing or source-acquisition capability. */
export async function programRepairFailureIsCurrent(
  tx: Prisma.TransactionClient,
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
  const source = await tx.festivalSource.findFirst({
    where: {
      id: sourceId,
      editionId,
      url: programAuthority.sourceUrl,
      festivalSlug: programAuthority.festivalSlug,
      editionYear: programAuthority.editionYear,
      enabled: true,
      configurationBackfilledAt: { not: null },
      edition: importedEditionWhere,
      updatedAt: completed,
      lastAttemptAt: completed,
      lastError: "parser_error",
      failureStartedAt: { lte: completed },
      consecutiveFailures: { gt: 0 },
      leaseOwner: null,
      leaseExpiresAt: null,
      leaseRecipeAttemptId: null,
      leaseRecipeRevision: null,
      leaseRecipeGeneration: null,
      reviewPinId: null,
    },
    select: { lastSuccessAt: true },
  });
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

  const [latest, prior] = await tx.recipeAttemptPin.findMany({
    where: { sourceId },
    orderBy: [{ claimedAt: "desc" }, { id: "desc" }],
    take: 2,
    select: { id: true, claimedAt: true, catalogueContext: true },
  });
  if (
    !latest ||
    latest.id !== attemptId ||
    latest.claimedAt > completed ||
    (source.lastSuccessAt && source.lastSuccessAt >= latest.claimedAt) ||
    latest.claimedAt.getTime() === prior?.claimedAt.getTime()
  )
    return false;

  const capture = await tx.importerRecipeCaptureRun.findUnique({
    where: {
      id: audit.captureId,
      sourceId,
      revision,
      pinId: attemptId,
      recordedBy: RECIPE_WORKER_LABEL,
      recordedAt: { lte: completed, gte: latest.claimedAt },
      expiresAt: { gt: now },
      stagedAttempt: null,
    },
    select: {
      manifest: true,
      manifestSha256: true,
      expiresAt: true,
      bodies: { select: { position: true, body: true }, take: MAX_DOCUMENTS + 1 },
    },
  });
  if (!capture) return false;
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  // Packed sequences share physical slots. The decoder validates the exact slots and body boundaries.
  if (
    manifest?.version !== 3 ||
    !manifest.programResult ||
    !validNativeProgramCount(selection.binding, manifest.documents.length) ||
    programBodyCount(manifest) !== capture.bodies.length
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
  const payload = decodeRecipeCapturePayload(manifest, capture.bodies);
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
