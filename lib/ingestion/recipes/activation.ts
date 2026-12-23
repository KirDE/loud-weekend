import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { hasLegacySourceParser } from "../../sources/repository.ts";
import {
  checkPreparedProgramRepair,
  readReviewedPageRepair,
  replayReviewedPageRepair,
} from "../recipe-program/repair-proposal.ts";
import { checkPreparedProgramRevision } from "../recipe-program/revision-case.ts";
import { migrationDigest } from "../recipe-migration-parity.ts";
import {
  admissionSelectionEvidence,
  verifyAdmissionSelection,
  type AdmissionSelectionEvidence,
} from "./admission-selection.ts";
import {
  archiveSelectionEvidence,
  verifyArchiveSelection,
  type ArchiveSelectionEvidence,
} from "./archive-selection.ts";
import { storeApprovedProgramControl } from "./capture-store.ts";
import { readRecipeCatalogueContext } from "./catalogue-context.ts";
import { readEarlyObservationPause, restoreFirstCheck } from "./early-observation-receipt.ts";
import {
  loadApplicableRecipeDraft,
  loadApplicableStoredRecipeDraft,
  RecipeNotApplicableError,
  requireRecipeAdministrator,
  type Captures,
} from "./drafts.ts";
import {
  hasVerifiedFestivalProgram,
  hasVerifiedPageRoster,
  isArchiveProgramScope,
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
  type ProgramArchivePredecessor,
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
import { readProgramEntryWitness, replayRecipe } from "./replay.ts";
import { verifyScopedLineupInterval } from "./review-lineup-scope.ts";
import {
  MAX_DECLARED_DOCUMENT_BYTES,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS,
  recipeEntryFetchUrl,
  recipeRevision,
  scopedLineupProfile,
} from "./schema.ts";
import { readSealedRecipePair, recipePairSha256 } from "./sealed-replay.ts";

export class RecipeSelectionConflictError extends Error {}
export class RecipeSelectionInputError extends Error {}

type ActivationTarget = {
  revision: number;
  captures: Captures;
  admissionEvidence?: AdmissionSelectionEvidence;
  archiveEvidence?: ArchiveSelectionEvidence;
  programEvidence?: ProgramSelectionEvidence;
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
};

function prepareActivationIntent(input: ActivationChange) {
  const { sourceId, actorId, expectedGeneration, reason: rawReason, target, programRepair } = input;
  const { programRevision } = input;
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
  const submitted = target?.captures ?? [];
  const archive = target?.archiveEvidence !== undefined;
  const program =
    target?.programEvidence === undefined
      ? undefined
      : programSelectionTarget.safeParse({
          revision,
          captures: submitted,
          programEvidence: target.programEvidence,
        });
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
  // Legacy receipts sort captures. Chains and complete programs bind each position to a role.
  const ordered =
    programEvidence &&
    "profile" in programEvidence &&
    (isChainedHtmlProgramScope(programEvidence) ||
      !!programEvidence.evidenceAuthority.storedVerification?.completeCandidate);
  if (!program && submitted.length > (archive ? 1 : MAX_DOCUMENTS))
    throw new RecipeSelectionInputError("Unexpected captured document count");
  const captures =
    program?.data.captures ??
    submitted.map(({ url, format, observedAt, body }) => {
      if (
        typeof body !== "string" ||
        Buffer.byteLength(body) > (archive ? MAX_DECLARED_DOCUMENT_BYTES : MAX_DOCUMENT_BYTES) ||
        typeof url !== "string" ||
        url.length > 2048 ||
        !["html", "json"].includes(format) ||
        typeof observedAt !== "string" ||
        observedAt.length !== 24
      ) {
        throw new RecipeSelectionInputError("Invalid captured document");
      }
      return { url, format, observedAt, body };
    });
  const evidence = captures.map(({ url, format, observedAt, body }) =>
    JSON.stringify([
      url,
      format,
      observedAt,
      createHash("sha256").update(body, "utf16le").digest("hex"),
    ]),
  );
  const parsedAdmission = admissionSelectionEvidence
    .optional()
    .safeParse(target?.admissionEvidence);
  if (!parsedAdmission.success)
    throw new RecipeSelectionInputError("Invalid linked admission selection evidence");
  const admissionEvidence = parsedAdmission.data;
  const parsedArchive = archiveSelectionEvidence.optional().safeParse(target?.archiveEvidence);
  if (!parsedArchive.success)
    throw new RecipeSelectionInputError("Invalid archive selection evidence");
  const archiveEvidence = parsedArchive.data;
  if ((programRepair || programRevision) && !programEvidence)
    throw new RecipeSelectionInputError("Program repair requires executable selection evidence");
  if ([archiveEvidence, admissionEvidence, programEvidence].filter(Boolean).length > 1)
    throw new RecipeSelectionInputError("Selection evidence must match one recipe profile");
  const intentVersion = archiveEvidence
    ? "recipe-selection-archive-v1"
    : admissionEvidence
      ? "recipe-selection-admission-v1"
      : programEvidence
        ? "recipe-selection-program-v1"
        : "recipe-selection-v1";
  const intent = [
    intentVersion,
    sourceId,
    actorId,
    expectedGeneration,
    revision,
    reason,
    ordered ? evidence : evidence.sort(),
    ...(admissionEvidence
      ? [
          {
            ...admissionEvidence,
            acquisition: admissionEvidence.acquisition
              .map((receipt) => JSON.stringify(receipt))
              .sort(),
          },
        ]
      : []),
    ...(archiveEvidence ? [archiveEvidence] : []),
    ...(programEvidence ? [programEvidence] : []),
    ...(programRepair ? [programRepair] : []),
    ...(programRevision ? [programRevision] : []),
    ...(replacesSelectionAuditId ? [{ replacesSelectionAuditId }] : []),
    ...(reviewedPageRepairCaseId ? [{ reviewedPageRepairCaseId }] : []),
  ];
  return {
    sourceId,
    actorId,
    expectedGeneration,
    revision,
    captures,
    admissionEvidence,
    archiveEvidence,
    programEvidence,
    programRepair,
    programRevision,
    replacesSelectionAuditId,
    reviewedPageRepairCaseId: programRepair?.verificationSha256
      ? programRepair.caseId
      : reviewedPageRepairCaseId,
    receiptKey: archiveEvidence
      ? "selectionIntentArchiveV1"
      : admissionEvidence
        ? "selectionIntentAdmissionV1"
        : programEvidence
          ? programSelectionReceiptKey
          : "selectionIntentV1",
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
      await requireRecipeAdministrator(tx, actorId);
      const active = await tx.importerRecipeActivation.findUnique({ where: { sourceId } });
      if ((active?.generation ?? 0) !== expectedGeneration || active?.revision === revision)
        throw new RecipeSelectionConflictError("Recipe activation has changed or is unchanged");
      const draft = await loadApplicableStoredRecipeDraft(tx, { sourceId, revision });
      if (draft.kind !== "program")
        throw new RecipeSelectionInputError("Program evidence requires an executable revision");
      const source = await readProgramSelectionSource(tx, sourceId, draft);
      if (
        !source ||
        !(await matchesProgramRegistration(
          tx,
          sourceId,
          draft,
          programEvidence.registrationAuditId,
        )) ||
        ("authorityAuditId" in programEvidence &&
          !(await matchesProgramSourceAuthority(
            tx,
            source,
            programEvidence.authorityAuditId,
            programEvidence,
          )))
      )
        throw new RecipeSelectionConflictError(
          "Executable recipe registration or source did not match",
        );
      const baseline = await readRecipeCatalogueContext(
        tx,
        draft.editionId,
        programCatalogueVersion(programEvidence),
      );
      const cardPair =
        "cardWitness" in programEvidence
          ? await readProgramCardWitness(tx, sourceId, draft, programEvidence.cardWitness)
          : undefined;
      const initialCardSelection =
        "cardWitness" in programEvidence &&
        active?.revision === programEvidence.cardWitness.revision;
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
        !reviewedPageRepair &&
        "profile" in programEvidence
      ) {
        const { profile, allowedFields, evidenceAuthority, authorityAuditId } = programEvidence;
        const proposed = {
          authority: { ...source.identity, profile, allowedFields, evidenceAuthority },
          authorityAuditId,
        };
        if (programStockStylesheet(proposed)) {
          const previous = await loadApplicableStoredRecipeDraft(tx, {
            sourceId,
            revision: active.revision,
          });
          if (previous.kind === "program") {
            const approved = await readProgramSelectionProof(
              tx,
              sourceId,
              previous,
              active.generation,
            );
            if (approved)
              stockStylesheetRefresh = await readProgramStockStylesheetRefresh(
                tx,
                sourceId,
                active.generation,
                previous,
                approved,
                draft,
                proposed,
              );
          }
        }
      }
      return {
        draft,
        source: source.identity,
        baseline,
        checkedAt: await selectionClock(tx),
        cardPair,
        initialCardSelection,
        stockStylesheetRefresh,
        reviewedPageRepair,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
  const { draft, source, baseline, checkedAt, cardPair, initialCardSelection } = context;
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
    initialCardSelection,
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
  if (!current?.revision) {
    if (replacesSelectionAuditId || !wholeSource) throw new RecipeSelectionConflictError(conflict);
    if (
      "profile" in proof.authority &&
      !(await preservesInactiveStockAuthority(tx, intent.sourceId, replacement, {
        authority: proof.authority,
      }))
    )
      throw new RecipeSelectionConflictError(conflict);
    return;
  }
  const previous = await loadApplicableStoredRecipeDraft(tx, {
    sourceId: intent.sourceId,
    revision: current.revision,
  });
  if (replacesSelectionAuditId && previous.kind !== "program")
    throw new RecipeSelectionConflictError(conflict);
  if (previous.kind === "program") {
    const approved = await readProgramSelectionProof(
      tx,
      intent.sourceId,
      previous,
      current.generation,
    );
    if (!approved) throw new RecipeSelectionConflictError(conflict);
    const before = programAuthorityReceipt(approved.authority);
    const after = proof.authority;
    if (replacesSelectionAuditId) {
      const source = await readProgramSelectionSource(tx, sourceId, previous);
      if (
        approved.selectionAuditId !== replacesSelectionAuditId ||
        previous.editionId !== replacement.editionId ||
        !("profile" in after) ||
        !source ||
        source.identity.festivalSlug !== before.festivalSlug ||
        !("authorityAuditId" in approved) ||
        !(await matchesProgramSourceAuthority(
          tx,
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
          tx,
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
    if (isDeepStrictEqual(before, after)) {
      const archivePredecessor =
        "archivePredecessor" in approved ? approved.archivePredecessor : undefined;
      if (
        archivePredecessor &&
        recipeEntryFetchUrl(previous.binding) !== recipeEntryFetchUrl(replacement.binding)
      )
        throw new RecipeSelectionConflictError(
          "Archive replacement must retain the approved declarative route",
        );
      return archivePredecessor;
    }
    if (
      stockStylesheetRefresh &&
      !intent.programRepair &&
      "profile" in proof.authority &&
      "authorityAuditId" in proof &&
      isDeepStrictEqual(
        stockStylesheetRefresh,
        await readProgramStockStylesheetRefresh(
          tx,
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
  if (isArchiveProgramScope(proof.authority)) {
    if (
      !previous.recipe.steps[0].archiveWatch ||
      !intent.programEvidence ||
      recipeEntryFetchUrl(previous.binding) !== recipeEntryFetchUrl(replacement.binding)
    )
      throw new RecipeSelectionConflictError(conflict);
    // Preflight verified the V3 seal and direct acquisition. Only the reader comes from the predecessor.
    const { pair, archiveWatch: prior } = readProgramEntryWitness(
      previous.binding,
      previous.recipe,
      intent.captures,
      { kind: "archive", programBinding: replacement.binding },
    );
    const diagnostic = "initialDiagnostic" in proof && proof.initialDiagnostic === true;
    if (!prior || (prior.outcome === "review") !== diagnostic)
      throw new RecipeSelectionConflictError(
        "Executable recipe changed the reviewed archive outcome",
      );
    return { revision: previous.revision, pairSha256: recipePairSha256(pair) };
  }
  if ("cardWitness" in proof.authority) {
    const { cardWitness, sourceUrl } = proof.authority;
    if (
      current.revision !== cardWitness.revision ||
      previous.recipe.steps[0].lineupCardInterval?.reviewPolicy !== "additive" ||
      previous.binding.origin + previous.binding.entryPath !== sourceUrl ||
      !readSealedRecipePair(previous.binding, previous.recipe, cardWitness.pairSha256)
    )
      throw new RecipeSelectionConflictError(conflict);
    // Preflight already compared the program's order and interval against this exact witness.
    return;
  }
  const links = previous.recipe.steps[0].lineupLinkInterval;
  if (
    !("artistPathPrefix" in proof.authority) ||
    !("observation" in proof && "scopedLinks" in proof.observation) ||
    !links ||
    previous.binding.origin + previous.binding.entryPath !== proof.authority.sourceUrl ||
    links.artistPathPrefix !== proof.authority.artistPathPrefix ||
    links.continuationText !== proof.authority.continuationText
  )
    throw new RecipeSelectionConflictError(conflict);
  const before = readProgramEntryWitness(previous.binding, previous.recipe, intent.captures, {
    kind: "links",
  }).observations.lineup;
  const { interval, scopedLinks } = proof.observation;
  if (
    !interval ||
    !scopedLinks ||
    !before?.interval ||
    before.interval.startDate !== interval.startDate ||
    before.interval.endDate !== interval.endDate ||
    !isDeepStrictEqual(before.scopedLinks?.items, scopedLinks.items)
  )
    throw new RecipeSelectionConflictError(
      "Executable recipe changed the reviewed lineup observation",
    );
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
      if (expectedProgram) await lockRecipeReviewAdministrator(tx, intent.actorId);
      else await requireRecipeAdministrator(tx, intent.actorId);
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
      const { programRevision } = intent;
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
      if (revision === null) {
        const source = await tx.festivalSource.findUnique({
          where: { id: intent.sourceId },
          select: { festivalSlug: true, strategies: true, parserKey: true },
        });
        if (!source || !hasLegacySourceParser(source))
          throw new RecipeSelectionConflictError("The source has no supported legacy parser");
      }

      let editionId: string | null = null;
      let documents: Prisma.InputJsonValue = [];
      let linkedAdmission: Awaited<ReturnType<typeof loadApplicableRecipeDraft>> | undefined;
      let archiveWatch: Awaited<ReturnType<typeof loadApplicableRecipeDraft>> | undefined;
      let programDraft: StoredProgramDraft | undefined;
      let archivePredecessor: ProgramArchivePredecessor | undefined;
      let scopedLineup:
        | {
            editionId: string;
            year: number;
            entryUrl: string;
            observation: ReturnType<typeof replayRecipe>["observations"]["lineup"];
          }
        | undefined;
      if (revision !== null) {
        const pair = await loadApplicableStoredRecipeDraft(tx, {
          ...where,
          revision,
        });
        editionId = pair.editionId;
        if (pair.kind === "program") {
          if (
            !expectedProgram ||
            expectedProgram.programProof.pairSha256 !== programPairSha256(pair)
          )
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
            archivePredecessor = await requireEquivalentProgramPredecessor(
              tx,
              intent,
              current,
              expectedProgram.programProof,
              pair,
              stockStylesheetRefresh,
            );
          }
          programDraft = pair;
        } else {
          if (pair.recipe.linkedAdmission && !intent.admissionEvidence)
            throw new RecipeSelectionConflictError(
              "Linked admission requires direct selection evidence",
            );
          if (!pair.recipe.linkedAdmission && intent.admissionEvidence)
            throw new RecipeSelectionInputError(
              "Admission evidence requires a linked admission revision",
            );
          const observesArchive = pair.recipe.steps[0].archiveWatch !== undefined;
          if (observesArchive && !intent.archiveEvidence)
            throw new RecipeSelectionConflictError(
              "Archive observation requires direct selection evidence",
            );
          if (observesArchive && current?.revision) {
            const previous = await loadApplicableStoredRecipeDraft(tx, {
              ...where,
              revision: current.revision,
            });
            if (previous.kind === "program") {
              const approval = await readProgramSelectionProof(
                tx,
                intent.sourceId,
                previous,
                current.generation,
              );
              const predecessor =
                approval && "archivePredecessor" in approval && approval.archivePredecessor;
              if (
                (previous.binding.entryMaxBytes && !approval) ||
                (predecessor &&
                  (predecessor.revision !== revision ||
                    !readSealedRecipePair(pair.binding, pair.recipe, predecessor.pairSha256)))
              )
                throw new RecipeSelectionConflictError(
                  "Archive rollback requires its approved declarative revision",
                );
            }
          }
          if (!observesArchive && intent.archiveEvidence)
            throw new RecipeSelectionInputError(
              "Archive evidence requires an archive observation revision",
            );
          if (pair.recipe.linkedAdmission) linkedAdmission = pair;
          else if (observesArchive) archiveWatch = pair;
          else {
            const checkedAt = Date.now();
            const replay = replayRecipe(pair.binding, pair.recipe, intent.captures);
            if (replay.documents.some((document) => Date.parse(document.observedAt) > checkedAt)) {
              throw new RecipeSelectionInputError(
                "Recipe evidence cannot be observed after activation",
              );
            }
            documents = replay.documents;
            if (scopedLineupProfile(pair.recipe.steps[0])) {
              scopedLineup = {
                editionId: pair.editionId,
                year: pair.binding.editionYear,
                entryUrl: pair.binding.origin + pair.binding.entryPath,
                observation: replay.observations.lineup,
              };
            }
          }
        }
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
        stockStylesheetRefresh || reviewedPageRepair || programRevision,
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
        (await restoreFirstCheck(tx, intent.sourceId, current.generation));
      let lineupInterval: Prisma.InputJsonValue | undefined;
      let admissionProof: Prisma.InputJsonValue | undefined;
      let archiveProof: Prisma.InputJsonValue | undefined;
      let programProof: Prisma.InputJsonValue | undefined;
      const sealedScope = linkedAdmission ?? archiveWatch ?? programDraft;
      const currentScope =
        scopedLineup ??
        (sealedScope && {
          editionId: sealedScope.editionId,
          year: sealedScope.binding.editionYear,
        });
      if (currentScope) {
        // Confirm the current edition after locking selection and source in the native claim order.
        // A failure here rolls back the pointer and the source version barrier.
        const [edition] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "FestivalEdition"
          WHERE id = ${currentScope.editionId} AND "recordState" = 'CURRENT' AND year = ${currentScope.year}
          FOR SHARE
        `;
        if (!edition) throw new RecipeSelectionConflictError("Recipe edition is not current");
        if (scopedLineup) {
          const currentEdition = await readRecipeCatalogueContext(tx, edition.id, 3);
          const interval = verifyScopedLineupInterval(
            scopedLineup.observation,
            scopedLineup.entryUrl,
            currentEdition,
          );
          if (interval.status === "blocked")
            throw new RecipeSelectionConflictError(interval.reason);
          lineupInterval = interval.interval;
        }
        if (linkedAdmission && intent.admissionEvidence) {
          const source = await tx.festivalSource.findUnique({
            where: { id: intent.sourceId, enabled: true, configurationBackfilledAt: { not: null } },
            select: { id: true },
          });
          if (!source)
            throw new RecipeSelectionConflictError("Linked admission source is not active");
          const baseline = await readRecipeCatalogueContext(tx, edition.id, 4);
          const [clock] = await tx.$queryRaw<[{ now: Date }]>`
            SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now
          `;
          const proof = verifyAdmissionSelection(
            linkedAdmission,
            intent.captures,
            intent.admissionEvidence,
            baseline,
            clock.now.toISOString(),
          );
          if (proof.status === "blocked") throw new RecipeSelectionConflictError(proof.reason);
          documents = proof.documents;
          const { version, manifestSha256, baselineSha256, expiresAt } = intent.admissionEvidence;
          admissionProof = {
            version,
            manifestSha256,
            baselineSha256,
            expiresAt,
            observation: proof.observation,
          };
        }
        if (archiveWatch && intent.archiveEvidence) {
          const source = await tx.festivalSource.findUnique({
            where: {
              id: intent.sourceId,
              editionId: edition.id,
              enabled: true,
              configurationBackfilledAt: { not: null },
            },
            select: { id: true },
          });
          if (!source)
            throw new RecipeSelectionConflictError("Archive observation source is not active");
          const [clock] = await tx.$queryRaw<[{ now: Date }]>`
            SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now
          `;
          const proof = verifyArchiveSelection(
            archiveWatch,
            intent.captures,
            intent.archiveEvidence,
            clock.now.toISOString(),
          );
          if (proof.status === "blocked") throw new RecipeSelectionConflictError(proof.reason);
          documents = proof.documents;
          const { version, manifestSha256, expiresAt } = intent.archiveEvidence;
          archiveProof = { version, manifestSha256, expiresAt, observation: proof.observation };
        }
        if (programDraft && expectedProgram && intent.programEvidence) {
          const proof = expectedProgram.programProof;
          const source = await readProgramSelectionSource(tx, intent.sourceId, programDraft);
          const { sourceUrl, festivalSlug, editionYear } = proof.authority;
          const version = programCatalogueVersion(proof.authority);
          const baseline = await readRecipeCatalogueContext(tx, edition.id, version);
          const now = await selectionClock(tx);
          if (
            (replacesSelectionAuditId &&
              (await readEarlyObservationPause(tx, intent.sourceId, new Date(now)))) ||
            !source ||
            !isDeepStrictEqual(source.identity, { sourceUrl, festivalSlug, editionYear }) ||
            ("authorityAuditId" in proof &&
              !(
                proof.authorityAuditId &&
                (await matchesProgramSourceAuthority(
                  tx,
                  source,
                  proof.authorityAuditId,
                  proof.authority,
                ))
              )) ||
            !(await matchesProgramRegistration(
              tx,
              intent.sourceId,
              programDraft,
              proof.registrationAuditId,
            )) ||
            baseline.version !== version ||
            migrationDigest(baseline) !== proof.baselineSha256 ||
            proof.expiresAt <= now
          )
            throw new RecipeSelectionConflictError(
              "Executable recipe selection evidence is no longer current",
            );
          documents = expectedProgram.documents;
          const approval = { ...proof, ...(archivePredecessor && { archivePredecessor }) };
          if ("initialDiagnostic" in proof && proof.initialDiagnostic) {
            programProof = approval;
          } else {
            const control = await storeApprovedProgramControl(
              tx,
              { sourceId: intent.sourceId, actorId: intent.actorId, draft: programDraft },
              intent.captures,
              intent.programEvidence.acquisition,
              now,
              "chainProof" in expectedProgram ? expectedProgram.chainProof : undefined,
            );
            programProof = {
              ...approval,
              controlCapture: { ...control, expiresAt: control.expiresAt.toISOString() },
            };
          }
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
            ...(lineupInterval && { lineupInterval }),
            ...(admissionProof && { admissionProof }),
            ...(archiveProof && { archiveProof }),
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
      await requireRecipeAdministrator(tx, intent.actorId);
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

/** One DB snapshot for the selection and its exact, immutable pair. For a claim, lock the pointer until commit. */
export async function readActiveStoredRecipe(
  tx: Prisma.TransactionClient,
  sourceId: string,
  mode: "preview" | "lease-claim",
) {
  const selection =
    mode === "lease-claim"
      ? (
          await tx.$queryRaw<Array<{ revision: number | null; generation: number }>>`
        SELECT "revision", "generation" FROM "ImporterRecipeActivation"
        WHERE "sourceId" = ${sourceId} FOR SHARE
      `
        )[0]
      : await tx.importerRecipeActivation.findUnique({ where: { sourceId } });
  if (selection?.revision == null) return null;
  const pair = await loadApplicableStoredRecipeDraft(tx, {
    sourceId,
    revision: selection.revision,
  });
  const active = { sourceId, revision: selection.revision, generation: selection.generation };
  if (pair.kind === "declarative") return { ...pair, ...active };
  const proof = await readProgramSelectionProof(tx, sourceId, pair, selection.generation);
  const source = await readProgramSelectionSource(tx, sourceId, pair);
  if (
    !proof ||
    !source ||
    source.identity.festivalSlug !== proof.authority.festivalSlug ||
    ("authorityAuditId" in proof &&
      !(await matchesProgramSourceAuthority(tx, source, proof.authorityAuditId, proof.authority)))
  )
    throw new RecipeNotApplicableError("Executable recipe selection has no matching approval");
  return { ...pair, ...active, programAuthority: proof.authority };
}

/** Existing declarative readers cannot consume an executable selection. */
export async function readActiveRecipe(
  tx: Prisma.TransactionClient,
  sourceId: string,
  mode: "preview" | "lease-claim",
) {
  const active = await readActiveStoredRecipe(tx, sourceId, mode);
  if (active?.kind === "program")
    throw new RecipeNotApplicableError(
      "Executable recipe is not available on the declarative path",
    );
  return active;
}

/** Read-only preview; never use this to authorize an acknowledgement. */
export async function pinActiveRecipe(db: PrismaClient, sourceId: string) {
  return db.$transaction((tx) => readActiveRecipe(tx, sourceId, "preview"), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}
