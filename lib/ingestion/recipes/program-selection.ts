import type { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  verifyProgramLineupEvidence,
  type ProgramLineupAuthority,
} from "../recipe-program/evidence.ts";
import { migrationDigest } from "../recipe-migration-parity.ts";
import {
  captureAcquisition,
  captureTimestamp,
  MAX_RECIPE_CAPTURE_RETENTION_MS,
  sha256Text,
  supportsCaptureFormat,
  type Capture,
} from "./capture.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { isDirectRecipeSource, type loadApplicableStoredRecipeDraft } from "./drafts.ts";
import { programCaptureInput } from "./program-captures.ts";
import { verifyScopedLineupInterval } from "./review-lineup-scope.ts";
import { prepareProgramCaptureSet } from "./sealed-replay.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const scope = {
  allowedFields: z.tuple([z.literal("lineup")]),
  artistPathPrefix: z
    .string()
    .max(120)
    .regex(/^\/(?:[A-Za-z0-9_-]+\/)+$/),
  continuationText: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !/\p{Cc}/u.test(value)),
};

const evidence = {
  version: z.literal(1),
  registrationAuditId: id,
  programSha256: digest,
  manifestSha256: digest,
  baselineSha256: digest,
  outputSha256: digest,
  expiresAt: captureTimestamp,
};

export const programSelectionEvidence = z.strictObject({
  ...evidence,
  ...scope,
  acquisition: z.tuple([
    captureAcquisition.refine(
      ({ contentType }) => contentType === null || supportsCaptureFormat(contentType, "html"),
    ),
  ]),
});
export type ProgramSelectionEvidence = z.infer<typeof programSelectionEvidence>;
export type StoredProgramDraft = Extract<
  Awaited<ReturnType<typeof loadApplicableStoredRecipeDraft>>,
  { kind: "program" }
>;

const selectionProof = z.object({
  ...evidence,
  pairSha256: digest,
  controlCapture: z
    .strictObject({ id: z.uuidv4(), manifestSha256: digest, expiresAt: captureTimestamp })
    .optional(),
  authority: z.strictObject({
    sourceUrl: captureAcquisition.shape.requestedUrl,
    festivalSlug: z.string().min(1).max(100),
    editionYear: z.int().min(2000).max(2099),
    ...scope,
  }) satisfies z.ZodType<ProgramLineupAuthority>,
});

export const programSelectionReceiptKey = "selectionIntentProgramV1";
export const recipeSelectionAction = "importer.recipe.selection.changed";

const registration = z.strictObject({
  editionId: id,
  revision: z.int().positive(),
  programSha256: digest,
});
const receipt = z.object({
  revision: z.int().positive(),
  generation: z.int().positive(),
  editionId: id,
  documents: z.tuple([z.object({ url: z.string(), observedAt: captureTimestamp, sha256: digest })]),
  programProof: selectionProof,
});
const programmedIntent = z.object({ [programSelectionReceiptKey]: digest });
const blocked = (reason: string) => ({ status: "blocked" as const, reason });

export function programPairSha256(draft: StoredProgramDraft) {
  return sha256Text(JSON.stringify({ binding: draft.binding, recipe: draft.recipe }));
}

export async function readProgramSelectionSource(
  tx: Prisma.TransactionClient,
  sourceId: string,
  draft: StoredProgramDraft,
) {
  const { editionYear, origin, entryPath } = draft.binding;
  const source = await tx.festivalSource.findFirst({
    where: {
      id: sourceId,
      enabled: true,
      editionId: draft.editionId,
      editionYear,
      url: origin + entryPath,
      parserKey: { not: null },
      cadenceSeconds: { gt: 0 },
      configurationBackfilledAt: { not: null },
      edition: { recordState: "CURRENT", year: editionYear },
    },
    select: {
      url: true,
      festivalSlug: true,
      festivalId: true,
      edition: { select: { festivalId: true } },
      fetchUrl: true,
      followLinkPattern: true,
      requestHeaders: true,
    },
  });
  if (!source || source.festivalId !== source.edition?.festivalId || !isDirectRecipeSource(source))
    return null;
  return { sourceUrl: source.url, festivalSlug: source.festivalSlug, editionYear };
}

export async function matchesProgramRegistration(
  tx: Prisma.TransactionClient,
  sourceId: string,
  draft: StoredProgramDraft,
  auditId: string,
) {
  const audit = await tx.adminAuditEntry.findUnique({
    where: {
      id: auditId,
      resourceKey: sourceId,
      action: "importer.recipe.draft.registered",
      actorId: { not: null },
      actorLabel: "importer-recipe-operator",
    },
    select: { afterValue: true },
  });
  const result = registration.safeParse(audit?.afterValue);
  return (
    result.success &&
    result.data.editionId === draft.editionId &&
    result.data.revision === draft.revision &&
    result.data.programSha256 === draft.programSha256
  );
}

export async function prepareProgramSelection(
  draft: StoredProgramDraft,
  approval: ProgramSelectionEvidence,
  source: NonNullable<Awaited<ReturnType<typeof readProgramSelectionSource>>>,
  captures: readonly Capture[],
  baseline: RecipeCatalogueContext,
  checkedAt: string,
) {
  if (baseline.version !== 3 || migrationDigest(baseline) !== approval.baselineSha256)
    return blocked("Executable recipe catalogue baseline changed");
  if (
    draft.binding.documentPaths.length !== 1 ||
    captures.length !== 1 ||
    captures[0].format !== "html" ||
    !captures[0].body.trim() ||
    draft.programSha256 !== approval.programSha256
  )
    return blocked("Executable recipe requires one exact approved HTML document");
  if (
    approval.expiresAt <= checkedAt ||
    captures[0].observedAt > checkedAt ||
    Date.parse(approval.expiresAt) - Date.parse(captures[0].observedAt) >
      MAX_RECIPE_CAPTURE_RETENTION_MS
  )
    return blocked("Executable recipe selection capture has expired or is outside retention");

  let sealed;
  try {
    sealed = prepareProgramCaptureSet(
      draft.binding,
      draft.recipe,
      captures,
      approval.expiresAt,
      approval.acquisition,
    );
  } catch {
    return blocked("Invalid executable recipe selection transport");
  }
  if (sealed.sha256 !== approval.manifestSha256)
    return blocked("Invalid executable recipe selection manifest");
  const input = programCaptureInput(draft.binding, sealed.captures);
  const { runRecipeProgram } = await import("../recipe-program/runner.ts");
  const result = await runRecipeProgram(draft.recipe.source, input);
  if (result.status !== "parsed" || migrationDigest(result.value) !== approval.outputSha256)
    return blocked("Executable recipe output differs from the reviewed output");

  const {
    allowedFields,
    artistPathPrefix,
    continuationText,
    acquisition: _acquisition,
    ...pins
  } = approval;
  const authority = { ...source, allowedFields, artistPathPrefix, continuationText };
  const proof = verifyProgramLineupEvidence(result.value, input.documents[0], authority);
  if (proof.status === "blocked") return proof;
  const interval = verifyScopedLineupInterval(proof.observation, source.sourceUrl, baseline);
  if (interval.status === "blocked") return interval;
  return {
    status: "verified" as const,
    documents: sealed.manifest.documents,
    programProof: {
      ...pins,
      pairSha256: sealed.manifest.pairSha256,
      authority,
      observation: proof.observation,
    },
  };
}

/** Rebuild the protected scope from one matching selection audit, also for historical replay. */
export async function readProgramSelectionProof(
  tx: Prisma.TransactionClient,
  sourceId: string,
  draft: StoredProgramDraft,
  generation: number,
) {
  const [audit, duplicate] = await tx.adminAuditEntry.findMany({
    where: {
      actorId: { not: null },
      actorLabel: "importer-recipe-operator",
      action: recipeSelectionAction,
      resourceKey: sourceId,
      afterValue: { path: ["generation"], equals: generation },
    },
    select: { afterValue: true, metadata: true, createdAt: true },
    take: 2,
  });
  const parsed = receipt.safeParse(audit?.afterValue);
  if (!audit || duplicate || !parsed.success || !programmedIntent.safeParse(audit.metadata).success)
    return null;
  const {
    revision,
    editionId,
    documents: [document],
    programProof,
  } = parsed.data;
  const { authority } = programProof;
  if (
    revision !== draft.revision ||
    parsed.data.generation !== generation ||
    editionId !== draft.editionId ||
    programProof.programSha256 !== draft.programSha256 ||
    programProof.pairSha256 !== programPairSha256(draft) ||
    authority.sourceUrl !== draft.binding.origin + draft.binding.entryPath ||
    authority.editionYear !== draft.binding.editionYear ||
    document.url !== authority.sourceUrl ||
    document.observedAt > audit.createdAt.toISOString() ||
    audit.createdAt.toISOString() >= programProof.expiresAt ||
    !(await matchesProgramRegistration(tx, sourceId, draft, programProof.registrationAuditId))
  )
    return null;
  return { ...programProof, documentSha256: document.sha256, observedAt: document.observedAt };
}
