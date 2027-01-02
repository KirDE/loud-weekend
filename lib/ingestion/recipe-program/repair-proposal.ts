import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { editionFactsIn } from "../edition-facts.ts";
import { jsonDigest } from "../recipes/json-digest.ts";
import { programCaptureInputSchema, sha256Text } from "../recipes/capture.ts";
import { loadApplicableStoredRecipeDraft, RecipeNotApplicableError } from "../recipes/drafts.ts";
import { programCaptureInput } from "../recipes/program-captures.ts";
import {
  matchesProgramRegistration,
  isArchiveProgramScope,
  ordinaryAdmissionRefusal,
  programAuthorityReceipt,
  programPairSha256,
  programSelectionTarget,
  readProgramSelectionSource,
  type ProgramAuthority,
  type StoredProgramDraft,
} from "../recipes/program-selection.ts";
import { lockRecipeReviewAdministrator } from "../recipes/review-preflight.ts";
import { projectDateReview } from "../recipes/review-date-plan.ts";
import { verifyScopedLineupInterval } from "../recipes/review-lineup-scope.ts";
import { prepareProgramCaptureSet } from "../recipes/sealed-replay.ts";
import {
  appendRecipeSourceAuthority,
  matchesSourceAuthorityReview,
  readRecipeSourceAuthority,
} from "../recipes/source-authority.ts";
import type { FestivalCandidate } from "../types.ts";
import { boundCapturedProgramResult, type RecipeProgramResult } from "./protocol.ts";
import {
  pageRepairVerification,
  readBoundProgramRepairCase,
  repairActorLabel,
  repairBlocked,
  repairTransaction,
  verifyRepairResult,
} from "./repair-case.ts";
import { factsMissingFromPages } from "./replacement-facts.ts";
import { runnerForBinding } from "./runner.ts";
import { runStoredProgram, runStoredRecipeVerification } from "./stored-verification.ts";
import { replacementUnproven } from "./unproven-detail.ts";
import { within } from "../../transaction-bridge.ts";

const preparedAction = "ingestion.recipe.program-repair.prepared";
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const targetSchema = programSelectionTarget.refine(
  ({ programEvidence }) => !isArchiveProgramScope(programEvidence),
);
const preparation = z.strictObject({
  version: z.literal(1),
  caseId: z.string().min(1),
  caseSha256: sha256,
  sourceId: z.string().min(1),
  editionId: z.string().min(1),
  generation: z.int().positive(),
  previousRevision: z.int().positive(),
  revision: z.int().positive(),
  pairSha256: sha256,
  baselineSha256: sha256,
  targetSha256: sha256,
  healthyOutputSha256: sha256,
  registrationAuditId: z.string().min(1),
});

type RepairTarget = z.infer<typeof targetSchema>;
type CaseKey = { actorId: string; sourceId: string; caseId: string };
type Proposal = CaseKey & {
  revision: number;
  registrationAuditId: string;
  replacementVerificationSha256?: string;
};
type RepairCase = Extract<
  Awaited<ReturnType<typeof readBoundProgramRepairCase>>,
  { status: "current" }
>;

function replacesProgram(draft: StoredProgramDraft, replacement: StoredProgramDraft) {
  return (
    replacement.editionId === draft.editionId &&
    replacement.revision > draft.revision &&
    replacement.recipe.revision > draft.recipe.revision &&
    replacement.recipe.recipeId === draft.recipe.recipeId &&
    replacement.recipe.engine === draft.recipe.engine &&
    replacement.recipe.verificationExecution === draft.recipe.verificationExecution &&
    replacement.programSha256 !== draft.programSha256 &&
    isDeepStrictEqual(replacement.binding, draft.binding)
  );
}

function selectionTargetDigest({ revision, captures, programEvidence }: RepairTarget) {
  return jsonDigest({
    revision,
    captures: captures.map(({ body, ...identity }) => ({
      ...programCaptureInputSchema.omit({ body: true }).parse(identity),
      sha256: sha256Text(body),
    })),
    programEvidence,
  });
}

async function loadReplacement(
  tx: Prisma.TransactionClient,
  current: RepairCase,
  { sourceId, revision, registrationAuditId, replacementVerificationSha256 }: Proposal,
) {
  try {
    const replacement = await loadApplicableStoredRecipeDraft(await within(tx), {
      sourceId,
      revision,
    });
    const { draft } = current;
    if (
      !replacesProgram(draft, replacement) ||
      (replacementVerificationSha256 === undefined
        ? replacement.recipe.verification !== draft.recipe.verification
        : !replacement.recipe.verification ||
          replacement.recipe.verification === draft.recipe.verification ||
          sha256Text(replacement.recipe.verification) !== replacementVerificationSha256) ||
      !(await matchesProgramRegistration(
        await within(tx),
        sourceId,
        replacement,
        registrationAuditId,
      ))
    )
      return null;
    return replacement;
  } catch (error) {
    if (error instanceof RecipeNotApplicableError) return null;
    throw error;
  }
}

/** A separate review can change the programs and their evidence, but must preserve the source contract. */
export async function reviewedReplacementAuthority(
  tx: Prisma.TransactionClient,
  sourceId: string,
  replacement: StoredProgramDraft,
  prior: NonNullable<RepairCase["scopeApproval"]>,
) {
  const source = await readProgramSelectionSource(await within(tx), sourceId, replacement);
  const approval = source && (await readRecipeSourceAuthority(await within(tx), source.scopeKey));
  if (
    !approval ||
    !isDeepStrictEqual(approval.review.fields.toSorted(), prior.review.fields.toSorted()) ||
    !isDeepStrictEqual(approval.review.effects.toSorted(), prior.review.effects.toSorted()) ||
    approval.review.sourceSha256 !== prior.review.sourceSha256 ||
    approval.review.transport !== prior.review.transport
  )
    return null;
  return approval;
}

/** Bind a separately reviewed page pair to the current native failure and its retained control. */
export async function readReviewedPageRepair(
  tx: Prisma.TransactionClient,
  key: CaseKey,
  replacement: StoredProgramDraft,
  { captures, programEvidence }: RepairTarget,
) {
  const current = await readBoundProgramRepairCase(tx, key);
  if (current.status === "blocked") return current;
  const { authority, draft, scopeApproval, failed, metadata } = current;
  if (
    !("profile" in authority) ||
    !("profile" in programEvidence) ||
    !replacesProgram(draft, replacement) ||
    !replacement.recipe.verification ||
    replacement.recipe.verification === draft.recipe.verification ||
    !scopeApproval
  )
    return repairBlocked("invalidReviewedPageReplacement");
  const before = pageRepairVerification(current, "administrator");
  const after = programEvidence.evidenceAuthority.storedVerification;
  if (
    !before ||
    !after ||
    !isDeepStrictEqual(authority.allowedFields, programEvidence.allowedFields) ||
    !isDeepStrictEqual(authority.evidenceAuthority, {
      ...programEvidence.evidenceAuthority,
      storedVerification: { ...after, sha256: before.sha256 },
    })
  )
    return repairBlocked("reviewedPageAuthorityChanged");
  const approval = await reviewedReplacementAuthority(tx, key.sourceId, replacement, scopeApproval);
  if (!approval || approval.id !== programEvidence.authorityAuditId)
    return repairBlocked("reviewedPageAuthorityChanged");
  if (
    !isDeepStrictEqual(captures, failed.captures) ||
    !isDeepStrictEqual(
      programEvidence.acquisition,
      failed.documents.map((doc) => doc.acquisition),
    ) ||
    programEvidence.expiresAt > metadata.failed.expiresAt ||
    programEvidence.expiresAt > metadata.healthy.expiresAt
  )
    return repairBlocked("reviewedPageCapturesChanged");
  return {
    ...current,
    replacement,
    replacementAuthority: {
      ...authority,
      evidenceAuthority: programEvidence.evidenceAuthority,
    },
    receipt: {
      caseId: key.caseId,
      caseSha256: jsonDigest(metadata),
      baselineSha256: jsonDigest(current.baseline),
      previousPairSha256: metadata.pairSha256,
      replacementPairSha256: programPairSha256(replacement),
      previousAuthorityAuditId: scopeApproval.id,
      replacementAuthorityAuditId: approval.id,
      failedManifestSha256: metadata.failed.manifestSha256,
      healthyManifestSha256: metadata.healthy.manifestSha256,
    },
  };
}

async function readProposal(tx: Prisma.TransactionClient, input: Proposal) {
  const current = await readBoundProgramRepairCase(tx, input);
  if (current.status === "blocked") return current;
  const replacement = await loadReplacement(tx, current, input);
  if (!replacement) return repairBlocked("invalidReplacement");
  const { authority } = current;
  const sha256 = input.replacementVerificationSha256;
  if (sha256 === undefined) return { ...current, replacement, replacementAuthority: undefined };
  const verification = pageRepairVerification(current, "event");
  if (!verification || !("profile" in authority))
    return repairBlocked("invalidReviewedPageReplacement");
  return {
    ...current,
    replacement,
    replacementAuthority: {
      ...authority,
      evidenceAuthority: {
        ...authority.evidenceAuthority,
        storedVerification: { ...verification, sha256 },
      },
    },
  };
}

function resultDigest(result: RecipeProgramResult) {
  return jsonDigest(result);
}

function repairMatchesEdition(
  observation: Extract<
    ReturnType<typeof verifyRepairResult>,
    { status: "verified" }
  >["observation"],
  entryUrl: string,
  baseline: RepairCase["baseline"],
) {
  if ("candidate" in observation) {
    if ("diagnosticYear" in observation)
      return (
        baseline.version === 4 &&
        observation.diagnosticYear === baseline.year &&
        observation.candidate.sourceUrl === entryUrl
      );
    const { candidate, catalogueTitleInterval, announcementInterval, editionInterval } =
      observation;
    // Undated announcements prove the edition and ordered credits, never an interval.
    // Keep the catalogue interval pinned to the snapshot for each replay.
    if (observation.undatedEdition) {
      const { id, year, startDate, endDate } = observation.undatedEdition;
      return (
        baseline.version === 4 &&
        baseline.editionId === id &&
        baseline.year === year &&
        baseline.startDate === startDate &&
        baseline.endDate === endDate &&
        candidate.sourceUrl === entryUrl &&
        candidate.startDate === undefined &&
        candidate.endDate === undefined
      );
    }
    const facts = editionFactsIn<FestivalCandidate>(candidate)?.value;
    if (facts)
      return (
        baseline.version === 5 &&
        facts.editionId === baseline.editionId &&
        facts.editionYear === baseline.year &&
        facts.city === baseline.city &&
        facts.sourceUrl === entryUrl
      );
    const { startDate, endDate } =
      editionInterval ?? announcementInterval ?? catalogueTitleInterval ?? candidate;
    return (
      (baseline.version === 4 || baseline.version === 5) &&
      candidate.sourceUrl === entryUrl &&
      startDate === baseline.startDate &&
      endDate === baseline.endDate &&
      (candidate.city === undefined || (baseline.version === 5 && candidate.city === baseline.city))
    );
  }
  if ("startDate" in observation) {
    if (baseline.version !== 4) return false;
    const plan = projectDateReview(observation, entryUrl, baseline);
    return plan.status === "planned" && plan.changes.length === 0;
  }
  return verifyScopedLineupInterval(observation, entryUrl, baseline).status === "matched";
}

export async function replacementSourceAuthority(
  tx: Prisma.TransactionClient,
  current: { sourceId: string; scopeApproval: RepairCase["scopeApproval"] },
  replacement: StoredProgramDraft,
  actorId: string,
) {
  const prior = current.scopeApproval;
  if (!prior) return null;
  const source = await readProgramSelectionSource(await within(tx), current.sourceId, replacement);
  if (!source || source.scopeKey.sourceSha256 !== prior.review.sourceSha256) return null;
  const key = source.scopeKey;
  // The repair changes the program, keeping the reviewed source fields and effects.
  const review = {
    ...prior.review,
    pairSha256: key.pairSha256,
    ...(key.verificationSha256 && { verificationSha256: key.verificationSha256 }),
  };
  const existing = await readRecipeSourceAuthority(await within(tx), key);
  if (existing) return matchesSourceAuthorityReview(review, existing.review) ? existing.id : null;
  return (await appendRecipeSourceAuthority(await within(tx), key, actorId, review)).id;
}

function replayBlocked<Reason extends string>(reason: Reason, result?: RecipeProgramResult) {
  return {
    ...repairBlocked(reason),
    ...(result?.status === "failed" && { failure: result.reason }),
  };
}

async function replayRepair(
  snapshot: RepairCase & { replacement: StoredProgramDraft },
  reviewedAuthority?: ProgramAuthority,
) {
  const { failed, healthy, draft, replacement, authority, baseline, metadata } = snapshot;
  // An empty result cannot independently prove that a broken archive recognizer was repaired.
  if ("profile" in authority && authority.evidenceAuthority.archiveOnly)
    return repairBlocked("replacementUnproven");
  const failedInput = programCaptureInput(draft.binding, failed.captures, failed.chainProof);
  const healthyInput = programCaptureInput(draft.binding, healthy.captures, healthy.chainProof);

  // Replay outside source/edition locks. Reuse the independent proof for a parser-only replacement.
  const run = runnerForBinding(draft.binding);
  const rawFailed = await run(draft.recipe.source, failedInput);
  const failedProof = await runStoredRecipeVerification(draft.recipe, failedInput, draft.binding);
  const oldFailed = boundCapturedProgramResult(
    rawFailed,
    rawFailed.status === "parsed" ? failedProof : undefined,
  );
  // A worker that exhausted its budget sealed no output or verifier result. A successful
  // rerun cannot reproduce that timing and supplies no authority for the replacement.
  const recoveredLimit =
    metadata.reason === "resourceLimit" &&
    failed.programResult.status === "failed" &&
    failed.programResult.reason === "resourceLimit" &&
    oldFailed.result.status === "parsed";
  if (!recoveredLimit && resultDigest(oldFailed.result) !== resultDigest(failed.programResult))
    return replayBlocked("failedReplayOutputChanged", oldFailed.result);
  const expectedProof = recoveredLimit ? undefined : oldFailed.verification;
  if (!isDeepStrictEqual(expectedProof, failed.verificationResult))
    return replayBlocked("failedReplayVerificationChanged", expectedProof);

  const original = await runStoredProgram(draft, healthyInput);
  const oldHealthy = boundCapturedProgramResult(original.result, original.verification);
  const healthyResult = oldHealthy.result;
  if (healthyResult.status !== "parsed") return replayBlocked("healthyReplayFailed", healthyResult);
  if ("programResult" in healthy) {
    if (resultDigest(healthyResult) !== resultDigest(healthy.programResult))
      return repairBlocked("healthyReplayOutputChanged");
    if (!isDeepStrictEqual(oldHealthy.verification, healthy.verificationResult))
      return replayBlocked("healthyReplayVerificationChanged", oldHealthy.verification);
  } else if (jsonDigest(healthyResult.value) !== healthy.outputSha256)
    return repairBlocked("selectionReplayOutputChanged");

  const newHealthy = await run(replacement.recipe.source, healthyInput);
  if (newHealthy.status === "failed") return replayBlocked("healthyReplacementFailed", newHealthy);
  if (resultDigest(newHealthy) !== resultDigest(healthyResult))
    return repairBlocked("healthyOutputChanged");
  const replacementHealthyProof = reviewedAuthority
    ? await runStoredRecipeVerification(replacement.recipe, healthyInput, replacement.binding)
    : oldHealthy.verification;
  if (reviewedAuthority && !isDeepStrictEqual(replacementHealthyProof, oldHealthy.verification))
    return replayBlocked("healthyVerificationChanged", replacementHealthyProof);
  const rawReplacement = await run(replacement.recipe.source, failedInput);
  if (rawReplacement.status === "failed")
    return replayBlocked("replacementExecutionFailed", rawReplacement);
  const replacementFailedProof = reviewedAuthority
    ? await runStoredRecipeVerification(replacement.recipe, failedInput, replacement.binding)
    : failedProof;
  const replacementRun = boundCapturedProgramResult(rawReplacement, replacementFailedProof);
  if (replacementRun.result.status !== "parsed") return repairBlocked("replacementUnproven");
  const newFailed = replacementRun.result;
  const fixed = verifyRepairResult(
    replacement,
    failed,
    newFailed,
    reviewedAuthority ?? authority,
    replacementRun.verification,
  );
  const control = verifyRepairResult(
    replacement,
    healthy,
    newHealthy,
    reviewedAuthority ?? authority,
    replacementHealthyProof,
  );
  if (fixed.status !== "verified")
    return replacementUnproven(
      newFailed.value,
      replacementRun.verification,
      reviewedAuthority ?? authority,
    );
  if (control.status !== "verified") return repairBlocked("replacementUnproven");
  if (
    !repairMatchesEdition(fixed.observation, authority.sourceUrl, failed.baseline) ||
    !repairMatchesEdition(fixed.observation, authority.sourceUrl, baseline) ||
    (!metadata.healthy.dateApprovalAuditId &&
      !repairMatchesEdition(control.observation, authority.sourceUrl, healthy.baseline)) ||
    !repairMatchesEdition(control.observation, authority.sourceUrl, baseline)
  )
    return repairBlocked("editionIntervalChanged");

  const { observation } = fixed;
  return { status: "verified" as const, newFailed, healthyResult, observation };
}

export function replayReviewedPageRepair(
  snapshot: Extract<Awaited<ReturnType<typeof readReviewedPageRepair>>, { status: "current" }>,
) {
  return replayRepair(snapshot, snapshot.replacementAuthority);
}

/** Rehearse the registered replacement and seal its selection target. */
export async function prepareProgramRepair(db: PrismaClient, input: Proposal) {
  const snapshot = await repairTransaction(db, (tx) => readProposal(tx, input));
  if (snapshot.status === "blocked") return snapshot;
  const replay = await replayRepair(snapshot, snapshot.replacementAuthority);
  if (replay.status === "blocked") return replay;
  const { failed, replacement, authority, baseline, metadata } = snapshot;
  const { newFailed, healthyResult, observation } = replay;
  const refusal =
    "candidate" in observation &&
    ordinaryAdmissionRefusal(replacement.binding, authority, observation.candidate);
  if (refusal) return { ...repairBlocked("selectionRefused"), detail: refusal };
  // A pair written in the same event cannot independently introduce a new admission claim.
  if (snapshot.replacementAuthority) {
    const original = failed.programResult;
    const prior = original.status === "parsed" && original.value.candidate;
    const next = newFailed.value.candidate;
    if (
      next &&
      typeof next === "object" &&
      "ticketStatus" in next &&
      (!prior ||
        typeof prior !== "object" ||
        !("ticketStatus" in prior) ||
        prior.ticketStatus !== next.ticketStatus)
    )
      return repairBlocked("replacementUnproven");
    const { documents } = programCaptureInput(
      replacement.binding,
      failed.captures,
      failed.chainProof,
    );
    const missing = factsMissingFromPages(
      newFailed.value,
      documents,
      replacement.binding,
      baseline,
    );
    if (missing.length) return { ...repairBlocked("factsNotOnPage"), detail: missing.join(", ") };
  }
  const { registrationAuditId, caseId, sourceId, actorId } = input;
  const expiresAt =
    metadata.failed.expiresAt < metadata.healthy.expiresAt
      ? metadata.failed.expiresAt
      : metadata.healthy.expiresAt;
  const acquisition = failed.documents.map(({ acquisition }) => acquisition);
  const sealed = prepareProgramCaptureSet(
    replacement.binding,
    replacement.recipe,
    failed.captures,
    expiresAt,
    acquisition,
    undefined,
    failed.chainProof,
  );
  const baselineSha256 = jsonDigest(baseline);
  const pairSha256 = programPairSha256(replacement);
  return repairTransaction(db, async (tx) => {
    const current = await readProposal(tx, input);
    if (current.status === "blocked") return current;
    if (
      !isDeepStrictEqual(current.metadata, metadata) ||
      jsonDigest(current.baseline) !== baselineSha256 ||
      programPairSha256(current.replacement) !== pairSha256 ||
      !isDeepStrictEqual(current.authority, authority) ||
      !isDeepStrictEqual(current.scopeApproval, snapshot.scopeApproval)
    )
      return repairBlocked("caseChanged");
    const {
      sourceUrl: _url,
      festivalSlug: _slug,
      editionYear: _year,
      ...scope
    } = programAuthorityReceipt(snapshot.replacementAuthority ?? authority);
    const needsScopeApproval = "profile" in authority || authority.allowedFields[0] === "startDate";
    const authorityAuditId = needsScopeApproval
      ? await replacementSourceAuthority(
          tx,
          { sourceId, scopeApproval: current.scopeApproval },
          current.replacement,
          actorId,
        )
      : null;
    if (needsScopeApproval && !authorityAuditId) return repairBlocked("replacementUnproven");
    const target = targetSchema.parse({
      revision: replacement.revision,
      captures: sealed.captures,
      programEvidence: {
        version: 1,
        registrationAuditId,
        acquisition,
        expiresAt,
        programSha256: replacement.programSha256,
        manifestSha256: sealed.sha256,
        baselineSha256,
        outputSha256: jsonDigest(newFailed.value),
        ...scope,
        ...(authorityAuditId && { authorityAuditId }),
      },
    });
    const afterValue = {
      version: 1,
      caseId,
      sourceId,
      editionId: metadata.editionId,
      generation: metadata.generation,
      previousRevision: metadata.revision,
      revision: replacement.revision,
      pairSha256,
      caseSha256: jsonDigest(metadata),
      baselineSha256,
      targetSha256: selectionTargetDigest(target),
      healthyOutputSha256: jsonDigest(healthyResult.value),
      registrationAuditId,
    };
    const where = {
      action: preparedAction,
      resourceKey: sourceId,
      target: caseId,
      actorId,
      actorLabel: repairActorLabel,
    };
    const [existing, duplicate] = await tx.adminAuditEntry.findMany({
      where: { ...where, afterValue: { path: ["revision"], equals: target.revision } },
      take: 2,
      select: { id: true, afterValue: true },
    });
    if (duplicate || (existing && !isDeepStrictEqual(existing.afterValue, afterValue)))
      return repairBlocked("preparationChanged");
    const audit =
      existing ??
      (await tx.adminAuditEntry.create({
        data: { ...where, afterValue },
        select: { id: true },
      }));
    return {
      status: "prepared" as const,
      caseId,
      preparationId: audit.id,
      sourceId,
      expectedGeneration: metadata.generation,
      verificationSha256: jsonDigest(afterValue),
      target,
    };
  });
}

/** Invoke in the activation transaction before changing its pointer, using the same repair target. */
export async function checkPreparedProgramRepair(
  tx: Prisma.TransactionClient,
  {
    actorId,
    sourceId,
    preparationId,
    expectedGeneration,
    target: submitted,
    replacementVerificationSha256,
  }: {
    actorId: string;
    sourceId: string;
    preparationId: string;
    expectedGeneration: number;
    target: unknown;
    replacementVerificationSha256?: string;
  },
) {
  await lockRecipeReviewAdministrator(await within(tx), actorId);
  const audit = await tx.adminAuditEntry.findUnique({
    where: {
      id: preparationId,
      resourceKey: sourceId,
      action: preparedAction,
      actorId,
      actorLabel: repairActorLabel,
    },
    select: { target: true, afterValue: true },
  });
  const parsed = preparation.safeParse(audit?.afterValue);
  const target = targetSchema.safeParse(submitted);
  if (!audit || !parsed.success || !target.success) return repairBlocked("invalidPreparation");
  const proof = parsed.data;
  if (
    audit.target !== proof.caseId ||
    proof.sourceId !== sourceId ||
    proof.generation !== expectedGeneration ||
    proof.revision !== target.data.revision ||
    proof.targetSha256 !== selectionTargetDigest(target.data)
  )
    return repairBlocked("invalidPreparation");
  const current = await readProposal(tx, {
    actorId,
    sourceId,
    caseId: proof.caseId,
    revision: proof.revision,
    registrationAuditId: proof.registrationAuditId,
    replacementVerificationSha256,
  });
  if (current.status === "blocked") return current;
  if (
    proof.generation !== current.metadata.generation ||
    proof.editionId !== current.metadata.editionId ||
    proof.previousRevision !== current.metadata.revision ||
    proof.caseSha256 !== jsonDigest(current.metadata) ||
    proof.baselineSha256 !== jsonDigest(current.baseline) ||
    proof.pairSha256 !== programPairSha256(current.replacement)
  )
    return repairBlocked("preparationChanged");
  return {
    status: "verified" as const,
    caseId: proof.caseId,
    verificationSha256: jsonDigest(proof),
  };
}
