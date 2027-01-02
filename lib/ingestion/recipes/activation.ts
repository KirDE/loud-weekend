import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  checkPreparedProgramRepair,
  readReviewedPageRepair,
  replayReviewedPageRepair,
} from "../recipe-program/repair-proposal.ts";
import { checkPreparedProgramRevision } from "../recipe-program/revision-case.ts";
import { importedEditionSql } from "../../catalog/new-edition.ts";
import { jsonDigest } from "./json-digest.ts";
import { storeApprovedProgramControl } from "./capture-store.ts";
import { readRecipeCatalogueContext } from "./catalogue-context.ts";
import { readEarlyObservationPause, restoreFirstCheck } from "./early-observation-receipt.ts";
import {
  loadApplicableStoredRecipeDraft,
  requireRecipeAdministrator,
  type Captures,
} from "./drafts.ts";
import {
  hasVerifiedFestivalProgram,
  hasVerifiedPageRoster,
  isChainedHtmlProgramScope,
  programSelectionTarget,
  matchesProgramSourceAuthority,
  matchesProgramRegistration,
  prepareProgramSelection,
  programAuthorityReceipt,
  programCatalogueVersion,
  programPairSha256,
  programSelectionReceiptKey,
  readProgramCardWitness,
  readProgramSelectionProof,
  readProgramSelectionSource,
  recipeSelectionAction,
  type ProgramSelectionEvidence,
  type StoredProgramDraft,
} from "./program-selection.ts";
import {
  matchesProgramStockStylesheetReplay,
  preservesInactiveStockAuthority,
  programStockStylesheet,
  readProgramStockStylesheetRefresh,
  type ProgramStockStylesheetRefresh,
} from "./program-stock-refresh.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";
import { recipeRevision } from "./schema.ts";
import { within } from "../../transaction-bridge.ts";

export class RecipeSelectionConflictError extends Error {}
export class RecipeSelectionInputError extends Error {}

type ActivationTarget = {
  revision: number;
  captures: Captures;
  programEvidence: ProgramSelectionEvidence;
} | null;

type ActivationChange = {
  sourceId: string;
  actorId: string;
  reason: string;
  expectedGeneration: number;
  replacesSelectionAuditId?: string;
  reviewedPageRepairCaseId?: string;
  target: ActivationTarget;
  programRepair?: {
    preparationId: string;
    caseId: string;
    eventId: string;
    verificationSha256?: string;
  };
  programRevision?: { eventId: string; preparationId: string; submissionSha256: string };
  /** A decided replacement with its own source authority, as after a selection of null. */
  recipeReplacement?: { decisionSha256: string };
};

function prepareActivationIntent(input: ActivationChange) {
  const { sourceId, actorId, expectedGeneration, reason: rawReason, target, programRepair } = input;
  const { programRevision, recipeReplacement } = input;
  const revision = target?.revision ?? null;
  if (
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0 ||
    (target && !recipeRevision.safeParse(revision).success)
  ) {
    throw new RecipeSelectionInputError("Invalid recipe activation generation or revision");
  }
  const reason = typeof rawReason === "string" ? rawReason.trim() : "";
  if (!reason || reason.length > 300 || /\p{Cc}/u.test(reason)) {
    throw new RecipeSelectionInputError("Recipe activation requires a concise audit reason");
  }
  const program = target && programSelectionTarget.safeParse(target);
  if (program && !program.success) {
    if (program.error.issues.some((issue) => issue.path[0] === "programEvidence"))
      throw new RecipeSelectionInputError("Invalid executable recipe selection evidence");
    throw new RecipeSelectionInputError("Invalid captured document");
  }
  const programEvidence = program?.data.programEvidence;
  const { replacesSelectionAuditId, reviewedPageRepairCaseId } = input;
  if (
    replacesSelectionAuditId !== undefined &&
    (!programEvidence ||
      programRepair ||
      typeof replacesSelectionAuditId !== "string" ||
      !replacesSelectionAuditId.trim())
  )
    throw new RecipeSelectionInputError("Scope replacement requires an explicit program selection");
  if (
    reviewedPageRepairCaseId !== undefined &&
    (!programEvidence ||
      programRepair ||
      replacesSelectionAuditId !== undefined ||
      typeof reviewedPageRepairCaseId !== "string" ||
      !reviewedPageRepairCaseId.trim())
  )
    throw new RecipeSelectionInputError(
      "Reviewed page repair requires an explicit program selection",
    );
  // Other receipts sort captures. Chains and complete programs bind each position to a role.
  const ordered =
    programEvidence &&
    "profile" in programEvidence &&
    (isChainedHtmlProgramScope(programEvidence) ||
      !!programEvidence.evidenceAuthority.storedVerification?.completeCandidate);
  const captures = program?.data.captures ?? [];
  const evidence = captures.map(({ url, format, observedAt, body }) =>
    JSON.stringify([
      url,
      format,
      observedAt,
      createHash("sha256").update(body, "utf16le").digest("hex"),
    ]),
  );
  if ((programRepair || programRevision || recipeReplacement) && !programEvidence)
    throw new RecipeSelectionInputError("Program repair requires executable selection evidence");
  const intent = [
    programEvidence ? "recipe-selection-program-v1" : "recipe-selection-v1",
    sourceId,
    actorId,
    expectedGeneration,
    revision,
    reason,
    ordered ? evidence : evidence.sort(),
    ...(programEvidence ? [programEvidence] : []),
    ...(programRepair ? [programRepair] : []),
    ...(programRevision ? [programRevision] : []),
    ...(recipeReplacement ? [recipeReplacement] : []),
    ...(replacesSelectionAuditId ? [{ replacesSelectionAuditId }] : []),
    ...(reviewedPageRepairCaseId ? [{ reviewedPageRepairCaseId }] : []),
  ];
  return {
    sourceId,
    actorId,
    expectedGeneration,
    revision,
    captures,
    programEvidence,
    programRepair,
    programRevision,
    recipeReplacement,
    replacesSelectionAuditId,
    reviewedPageRepairCaseId: programRepair?.verificationSha256
      ? programRepair.caseId
      : reviewedPageRepairCaseId,
    receiptKey: programEvidence ? programSelectionReceiptKey : "selectionIntentV1",
    reason,
    digest: createHash("sha256").update(JSON.stringify(intent)).digest("hex"),
  };
}

async function selectionClock(tx: Prisma.TransactionClient) {
  const [clock] = await tx.$queryRaw<[{ now: Date }]>`
    SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now
  `;
  return clock.now.toISOString();
}

async function readProgramSelectionReview(
  db: Pick<PrismaClient, "$transaction">,
  intent: ReturnType<typeof prepareActivationIntent>,
) {
  const {
    sourceId,
    actorId,
    expectedGeneration,
    revision,
    programEvidence,
    reviewedPageRepairCaseId,
  } = intent;
  if (revision === null || !programEvidence) return;
  const context = await db.$transaction(
    async (tx) => {
      if (!reviewedPageRepairCaseId) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await requireRecipeAdministrator(await within(tx), actorId);
      const active = await tx.importerRecipeActivation.findUnique({ where: { sourceId } });
      if ((active?.generation ?? 0) !== expectedGeneration || active?.revision === revision)
        throw new RecipeSelectionConflictError("Recipe activation has changed or is unchanged");
      const draft = await loadApplicableStoredRecipeDraft(await within(tx), { sourceId, revision });
      const source = await readProgramSelectionSource(await within(tx), sourceId, draft);
      if (
        !source ||
        !(await matchesProgramRegistration(
          await within(tx),
          sourceId,
          draft,
          programEvidence.registrationAuditId,
        )) ||
        ("authorityAuditId" in programEvidence &&
          !(await matchesProgramSourceAuthority(
            await within(tx),
            source,
            programEvidence.authorityAuditId,
            programEvidence,
          )))
      )
        throw new RecipeSelectionConflictError(
          "Executable recipe registration or source did not match",
        );
      const baseline = await readRecipeCatalogueContext(
        await within(tx),
        draft.editionId,
        programCatalogueVersion(programEvidence),
      );
      const cardPair =
        "cardWitness" in programEvidence
          ? await readProgramCardWitness(
              await within(tx),
              sourceId,
              draft,
              programEvidence.cardWitness,
            )
          : undefined;
      const reviewedPageRepair = reviewedPageRepairCaseId
        ? await readReviewedPageRepair(
            tx,
            { sourceId, actorId, caseId: reviewedPageRepairCaseId },
            draft,
            { revision, captures: intent.captures, programEvidence },
          )
        : undefined;
      if (reviewedPageRepair?.status === "blocked")
        throw new RecipeSelectionConflictError(reviewedPageRepair.reason);
      let stockStylesheetRefresh: ProgramStockStylesheetRefresh | undefined;
      if (
        active?.revision &&
        !intent.programRepair &&
        !intent.programRevision &&
        !intent.recipeReplacement &&
        !reviewedPageRepair &&
        "profile" in programEvidence
      ) {
        const { profile, allowedFields, evidenceAuthority, authorityAuditId } = programEvidence;
        const proposed = {
          authority: { ...source.identity, profile, allowedFields, evidenceAuthority },
          authorityAuditId,
        };
        if (programStockStylesheet(proposed)) {
          const previous = await loadApplicableStoredRecipeDraft(await within(tx), {
            sourceId,
            revision: active.revision,
          });
          const approved = await readProgramSelectionProof(
            await within(tx),
            sourceId,
            previous,
            active.generation,
          );
          if (approved)
            stockStylesheetRefresh = await readProgramStockStylesheetRefresh(
              await within(tx),
              sourceId,
              active.generation,
              previous,
              approved,
              draft,
              proposed,
            );
        }
      }
      return {
        draft,
        source: source.identity,
        baseline,
        checkedAt: await selectionClock(tx),
        cardPair,
        stockStylesheetRefresh,
        reviewedPageRepair,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
  const { draft, source, baseline, checkedAt, cardPair } = context;
  // The event path already replayed both pairs and rechecks its sealed preparation under lock.
  if (context.reviewedPageRepair && !intent.programRepair) {
    const replay = await replayReviewedPageRepair(context.reviewedPageRepair);
    if (replay.status === "blocked") throw new RecipeSelectionConflictError(replay.reason);
  }
  const proof = await prepareProgramSelection(
    draft,
    programEvidence,
    source,
    intent.captures,
    baseline,
    checkedAt,
    cardPair,
  );
  if (proof.status === "blocked") throw new RecipeSelectionConflictError(proof.reason);
  if (context.reviewedPageRepair)
    return { ...proof, reviewedPageRepair: context.reviewedPageRepair.receipt };
  const { stockStylesheetRefresh } = context;
  if (stockStylesheetRefresh) {
    if (
      !("unchangedStockStatement" in proof) ||
      !(await matchesProgramStockStylesheetReplay(
        draft,
        intent.captures[0],
        stockStylesheetRefresh,
      ))
    )
      throw new RecipeSelectionConflictError(
        "Executable stock stylesheet refresh must preserve the reviewed stock observation",
      );
    return { ...proof, stockStylesheetRefresh };
  }
  return proof;
}

async function requireEquivalentProgramPredecessor(
  tx: Prisma.TransactionClient,
  intent: NonNullable<ReturnType<typeof prepareActivationIntent>>,
  current: { revision: number | null; generation: number } | null,
  proof: NonNullable<Awaited<ReturnType<typeof readProgramSelectionReview>>>["programProof"],
  replacement: StoredProgramDraft,
  stockStylesheetRefresh?: ProgramStockStylesheetRefresh,
) {
  const wholeSource = "authorityAuditId" in proof;
  const conflict =
    "profile" in proof.authority
      ? "Executable recipe must preserve the current source authority"
      : wholeSource
        ? "Executable recipe must preserve the current dates authority"
        : "Executable recipe must preserve the current lineup authority";
  const { sourceId, replacesSelectionAuditId } = intent;
  if (!current?.revision || intent.recipeReplacement) {
    if (replacesSelectionAuditId || !wholeSource) throw new RecipeSelectionConflictError(conflict);
    if (
      "profile" in proof.authority &&
      !(await preservesInactiveStockAuthority(await within(tx), intent.sourceId, replacement, {
        authority: proof.authority,
      }))
    )
      throw new RecipeSelectionConflictError(conflict);
    return;
  }
  const previous = await loadApplicableStoredRecipeDraft(await within(tx), {
    sourceId: intent.sourceId,
    revision: current.revision,
  });
  const approved = await readProgramSelectionProof(
    await within(tx),
    intent.sourceId,
    previous,
    current.generation,
  );
  if (!approved) throw new RecipeSelectionConflictError(conflict);
  const before = programAuthorityReceipt(approved.authority);
  const after = proof.authority;
  if (replacesSelectionAuditId) {
    const source = await readProgramSelectionSource(await within(tx), sourceId, previous);
    if (
      approved.selectionAuditId !== replacesSelectionAuditId ||
      previous.editionId !== replacement.editionId ||
      !("profile" in after) ||
      !source ||
      source.identity.festivalSlug !== before.festivalSlug ||
      !("authorityAuditId" in approved) ||
      !(await matchesProgramSourceAuthority(
        await within(tx),
        source,
        approved.authorityAuditId,
        approved.authority,
      ))
    )
      throw new RecipeSelectionConflictError(conflict);
    const from = { ...previous, programAuthority: approved.authority };
    const to = { ...replacement, programAuthority: after };
    if (hasVerifiedPageRoster(from) && hasVerifiedFestivalProgram(to)) return;
    if (hasVerifiedFestivalProgram(from) && hasVerifiedPageRoster(to)) {
      // A rollback must restore the exact selection displaced by this expansion.
      const prior = await readProgramSelectionProof(
        await within(tx),
        sourceId,
        replacement,
        current.generation - 1,
      );
      if (
        prior &&
        isDeepStrictEqual(prior.authority, after) &&
        (await tx.adminAuditEntry.findUnique({
          where: {
            id: replacesSelectionAuditId,
            metadata: { path: ["replacesSelectionAuditId"], equals: prior.selectionAuditId },
          },
          select: { id: true },
        }))
      )
        return;
    }
    throw new RecipeSelectionConflictError(conflict);
  }
  if (isDeepStrictEqual(before, after)) return;
  if (
    stockStylesheetRefresh &&
    !intent.programRepair &&
    "profile" in proof.authority &&
    "authorityAuditId" in proof &&
    isDeepStrictEqual(
      stockStylesheetRefresh,
      await readProgramStockStylesheetRefresh(
        await within(tx),
        intent.sourceId,
        current.generation,
        previous,
        approved,
        replacement,
        { authority: proof.authority, authorityAuditId: proof.authorityAuditId },
      ),
    )
  )
    return;
  if (
    !intent.programRepair &&
    previous.binding.linkedText &&
    replacement.binding.linkedText &&
    previous.binding.linkedText.documentPath !== replacement.binding.linkedText.documentPath &&
    "authorityAuditId" in proof &&
    "profile" in before &&
    "profile" in after &&
    before.evidenceAuthority.linkedText &&
    after.evidenceAuthority.linkedText &&
    isDeepStrictEqual(
      { ...before, evidenceAuthority: before.evidenceAuthority.linkedText.template },
      { ...after, evidenceAuthority: after.evidenceAuthority.linkedText.template },
    )
  )
    return; // A separately reviewed module can have different compiled presentation locators.
  throw new RecipeSelectionConflictError(conflict);
}

/** Internal control plane only; selecting a revision does not schedule an import. */
export async function changeRecipeActivation(
  db: Pick<PrismaClient, "$transaction">,
  input: ActivationChange,
) {
  const intent = prepareActivationIntent(input);
  const expectedProgram = await readProgramSelectionReview(db, intent);
  const stockStylesheetRefresh =
    expectedProgram && "stockStylesheetRefresh" in expectedProgram
      ? expectedProgram.stockStylesheetRefresh
      : undefined;
  const reviewedPageRepair =
    expectedProgram && "reviewedPageRepair" in expectedProgram
      ? expectedProgram.reviewedPageRepair
      : undefined;
  return db.$transaction(
    async (tx) => {
      if (expectedProgram) await lockRecipeReviewAdministrator(await within(tx), intent.actorId);
      else await requireRecipeAdministrator(await within(tx), intent.actorId);
      if (intent.programRepair) {
        const repair = await checkPreparedProgramRepair(tx, {
          ...intent,
          preparationId: intent.programRepair.preparationId,
          replacementVerificationSha256: intent.programRepair.verificationSha256,
          target: input.target,
        });
        if (repair.status === "blocked" || repair.caseId !== intent.programRepair.caseId)
          throw new RecipeSelectionConflictError(
            repair.status === "blocked" ? repair.reason : "Program repair case changed",
          );
      }
      const { programRevision, recipeReplacement } = intent;
      if (
        programRevision &&
        !(await checkPreparedProgramRevision(tx, {
          ...intent,
          preparationId: programRevision.preparationId,
          target: input.target,
        }))
      )
        throw new RecipeSelectionConflictError("Program revision case changed");
      const where = { sourceId: intent.sourceId };
      const current = await tx.importerRecipeActivation.findUnique({ where });
      if ((current?.generation ?? 0) !== intent.expectedGeneration)
        throw new RecipeSelectionConflictError("Recipe activation has changed");
      const { revision } = intent;
      const { replacesSelectionAuditId } = intent;
      if ((current?.revision ?? null) === revision)
        throw new RecipeSelectionConflictError("Recipe activation is unchanged");
      let editionId: string | null = null;
      let documents: Prisma.InputJsonValue = [];
      let programDraft: StoredProgramDraft | undefined;
      if (revision !== null) {
        const pair = await loadApplicableStoredRecipeDraft(await within(tx), {
          ...where,
          revision,
        });
        editionId = pair.editionId;
        if (!expectedProgram || expectedProgram.programProof.pairSha256 !== programPairSha256(pair))
          throw new RecipeSelectionConflictError(
            "Executable recipe requires exact reviewed direct evidence",
          );
        if (reviewedPageRepair && intent.programEvidence) {
          const checked = await readReviewedPageRepair(
            tx,
            { ...intent, caseId: reviewedPageRepair.caseId },
            pair,
            { revision, captures: intent.captures, programEvidence: intent.programEvidence },
          );
          if (
            checked.status === "blocked" ||
            !isDeepStrictEqual(checked.receipt, reviewedPageRepair)
          )
            throw new RecipeSelectionConflictError(
              checked.status === "blocked" ? checked.reason : "Reviewed page repair case changed",
            );
        } else if (!programRevision) {
          await requireEquivalentProgramPredecessor(
            tx,
            intent,
            current,
            expectedProgram.programProof,
            pair,
            stockStylesheetRefresh,
          );
        }
        programDraft = pair;
      }

      const generation = intent.expectedGeneration + 1;
      const next = current
        ? await tx.importerRecipeActivation.update({
            where: { ...where, generation: current.generation },
            data: { revision, generation },
          })
        : await tx.importerRecipeActivation.create({ data: { ...where, revision, generation } });

      // Write the same row that every native claim locks. This creates a version
      // barrier for repeatable-read claims, including the first selection (there
      // is no existing activation row to lock). Preserve all operational fields.
      const replacesUnleased = Boolean(
        stockStylesheetRefresh || reviewedPageRepair || programRevision || recipeReplacement,
      );
      const fenced = await tx.$executeRaw`
        UPDATE "FestivalSource"
        SET "legacyReviewAfter" = greatest(clock_timestamp() AT TIME ZONE 'UTC', "lastAttemptAt")
        WHERE id = ${intent.sourceId}
          AND (${revision}::int IS NULL OR "leaseRecipeRevision" IS NOT NULL
            OR "leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
          AND (NOT ${replacesUnleased} OR "leaseExpiresAt" IS NULL
            OR "leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
          AND (NOT ${Boolean(reviewedPageRepair)} OR "deprecatedAt" IS NULL)
          AND (NOT ${Boolean(replacesSelectionAuditId)} OR (
            "leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL AND "leaseRecipeAttemptId" IS NULL
            AND "leaseRecipeRevision" IS NULL AND "leaseRecipeGeneration" IS NULL AND "reviewPinId" IS NULL
            AND "deprecatedAt" IS NULL AND "lastError" IS NULL AND "failureStartedAt" IS NULL
            AND "consecutiveFailures" = 0 AND "lastAttemptAt" = "lastSuccessAt"
            AND "nextRunAt" <= "lastSuccessAt" + make_interval(secs => "cadenceSeconds")))
      `;
      if (replacesSelectionAuditId && fenced !== 1)
        throw new RecipeSelectionConflictError("Scope replacement requires an idle healthy source");
      if (fenced !== 1) {
        throw new RecipeSelectionConflictError(
          reviewedPageRepair
            ? "Reviewed page repair requires an active source without a live lease"
            : stockStylesheetRefresh
              ? "Executable stock stylesheet refresh cannot replace a live lease"
              : "Recipe selection cannot replace a live legacy lease",
        );
      }

      const restoredFirstCheck =
        !reviewedPageRepair &&
        current !== null &&
        (await restoreFirstCheck(await within(tx), intent.sourceId, current.generation));
      let programProof: Prisma.InputJsonValue | undefined;
      if (programDraft && expectedProgram && intent.programEvidence) {
        // Confirm the current edition after locking selection and source in the native claim order.
        // A failure here rolls back the pointer and the source version barrier.
        const [edition] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "FestivalEdition" edition
          WHERE id = ${programDraft.editionId} AND ${importedEditionSql("edition")}
            AND year = ${programDraft.binding.editionYear}
          FOR SHARE
        `;
        if (!edition) throw new RecipeSelectionConflictError("Recipe edition is not current");
        const proof = expectedProgram.programProof;
        const source = await readProgramSelectionSource(
          await within(tx),
          intent.sourceId,
          programDraft,
        );
        const { sourceUrl, festivalSlug, editionYear } = proof.authority;
        const version = programCatalogueVersion(proof.authority);
        const baseline = await readRecipeCatalogueContext(await within(tx), edition.id, version);
        const now = await selectionClock(tx);
        if (
          (replacesSelectionAuditId &&
            (await readEarlyObservationPause(await within(tx), intent.sourceId, new Date(now)))) ||
          !source ||
          !isDeepStrictEqual(source.identity, { sourceUrl, festivalSlug, editionYear }) ||
          ("authorityAuditId" in proof &&
            !(
              proof.authorityAuditId &&
              (await matchesProgramSourceAuthority(
                await within(tx),
                source,
                proof.authorityAuditId,
                proof.authority,
              ))
            )) ||
          !(await matchesProgramRegistration(
            await within(tx),
            intent.sourceId,
            programDraft,
            proof.registrationAuditId,
          )) ||
          baseline.version !== version ||
          jsonDigest(baseline) !== proof.baselineSha256 ||
          proof.expiresAt <= now
        )
          throw new RecipeSelectionConflictError(
            "Executable recipe selection evidence is no longer current",
          );
        documents = expectedProgram.documents;
        if ("initialDiagnostic" in proof && proof.initialDiagnostic) {
          programProof = proof;
        } else {
          const control = await storeApprovedProgramControl(
            await within(tx),
            { sourceId: intent.sourceId, actorId: intent.actorId, draft: programDraft },
            intent.captures,
            intent.programEvidence.acquisition,
            now,
            "chainProof" in expectedProgram ? expectedProgram.chainProof : undefined,
          );
          programProof = {
            ...proof,
            controlCapture: { ...control, expiresAt: control.expiresAt.toISOString() },
          };
        }
      }

      await tx.adminAuditEntry.create({
        data: {
          actorId: intent.actorId,
          actorLabel: "importer-recipe-operator",
          action: recipeSelectionAction,
          resourceKey: intent.sourceId,
          beforeValue: {
            revision: current?.revision ?? null,
            generation: current?.generation ?? 0,
          },
          afterValue: {
            revision,
            generation,
            editionId,
            documents,
            ...(programProof && { programProof }),
          },
          metadata: {
            reason: intent.reason,
            [intent.receiptKey]: intent.digest,
            ...(restoredFirstCheck && { restoredFirstCheck }),
            ...(replacesSelectionAuditId && { replacesSelectionAuditId }),
            ...(stockStylesheetRefresh && { stockStylesheetRefresh }),
            ...(reviewedPageRepair && { reviewedPageRepair }),
            ...(intent.programRepair && { programRepair: intent.programRepair }),
            ...(programRevision && { programRevision }),
            ...(recipeReplacement && { recipeReplacement }),
          },
        },
      });
      return next;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

/** Reconcile a lost response against the original audit, never the active pointer. */
export async function findRecipeActivationReceipt(db: PrismaClient, input: ActivationChange) {
  const intent = prepareActivationIntent(input);
  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(await within(tx), intent.actorId);
      const matches = await tx.adminAuditEntry.findMany({
        where: {
          actorId: intent.actorId,
          action: recipeSelectionAction,
          resourceKey: intent.sourceId,
          metadata: { path: [intent.receiptKey], equals: intent.digest },
        },
        select: { id: true, createdAt: true },
        take: 2,
      });
      if (matches.length > 1) throw new Error("Ambiguous recipe activation receipt");
      const receipt = matches[0];
      return receipt
        ? {
            ...receipt,
            sourceId: intent.sourceId,
            revision: intent.revision,
            generation: intent.expectedGeneration + 1,
          }
        : null;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}
