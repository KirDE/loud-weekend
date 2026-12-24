import { Prisma, type PrismaClient } from "@prisma/client";
import { hiddenEditionField } from "../../catalog/new-edition.ts";
import { isPrismaSerializationConflict } from "../../prisma-errors.ts";
import { sha256Text } from "./capture.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
  requiredProgramHtmlChild,
} from "./program-captures.ts";
import { replayRecipe } from "./replay.ts";
import {
  RecipeTargetError,
  followProgramHtmlChild,
  optionalProgramHtml,
  readsModuleScript,
  selectedProgramLink,
  recipeBinding,
  recipeEntryFetchUrl,
  recipeProgram,
  scopedLineupProfile,
  validateRecipePair,
  type RecipeBinding,
} from "./schema.ts";
import {
  appendRecipeSourceAuthority,
  matchesSourceAuthorityReview,
  readRecipeSourceAuthority,
  recipeSourceAuthorityKey,
  recipeSourceAuthorityReview,
} from "./source-authority.ts";
import { ZodError } from "zod";

export class RecipeNotApplicableError extends Error {}
export class RecipeAdministratorRequiredError extends Error {}

export type Captures = Parameters<typeof replayRecipe>[2];

export type PreviewCaptures =
  | { mode: "shared"; captures: Captures }
  | { mode: "per-revision"; before: Captures; after: Captures };

export function registeredSource(db: Pick<Prisma.TransactionClient, "festivalSource">, id: string) {
  return db.festivalSource.findUnique({
    where: { id },
    include: {
      edition: {
        select: {
          year: true,
          festivalId: true,
          recordState: true,
          // Set only while a new festival waits for its first observation.
          provenance: { where: { field: hiddenEditionField }, select: { id: true }, take: 1 },
        },
      },
    },
  });
}

export function isDirectRecipeSource(source: {
  fetchUrl: string | null;
  followLinkPattern: string | null;
  requestHeaders: unknown;
}) {
  return (
    source.fetchUrl === null && source.followLinkPattern === null && source.requestHeaders === null
  );
}

export function matchesProgramSourceTransport(
  source: Parameters<typeof isDirectRecipeSource>[0],
  binding: RecipeBinding,
) {
  return (
    source.requestHeaders === null &&
    source.fetchUrl === (binding.registeredFetchUrl ? recipeEntryFetchUrl(binding) : null) &&
    (readsModuleScript(binding) ||
      source.followLinkPattern === (followProgramHtmlChild(binding)?.followLinkPattern ?? null))
  );
}

export function isArchiveWatchSource(
  source: Parameters<typeof isDirectRecipeSource>[0] & {
    strategies: string[];
    parserKey: string | null;
  },
) {
  return (
    isDirectRecipeSource(source) &&
    source.parserKey === "manual_review" &&
    source.strategies.length === 1 &&
    source.strategies[0] === "manual_review"
  );
}

export function assertBoundSource(
  source: Awaited<ReturnType<typeof registeredSource>>,
  binding: RecipeBinding,
  editionId: string,
) {
  if (
    !source?.edition ||
    source.edition.recordState === "ARCHIVED" ||
    source.editionId !== editionId ||
    source.edition.year !== binding.editionYear ||
    source.editionYear !== binding.editionYear ||
    source.festivalId !== source.edition.festivalId ||
    source.url !== binding.origin + binding.entryPath
  )
    throw new RecipeNotApplicableError("Recipe does not match the registered source and edition");
  return source;
}

function assertSource(
  input: Awaited<ReturnType<typeof registeredSource>>,
  { binding, recipe }: ReturnType<typeof validateRecipePair>,
  editionId: string,
) {
  const source = assertBoundSource(input, binding, editionId);
  const edition = source.edition;
  if (
    scopedLineupProfile(recipe.steps[0]) &&
    (edition?.recordState !== "CURRENT" || !isDirectRecipeSource(source))
  ) {
    throw new RecipeNotApplicableError(
      "Scoped lineup recipe requires the exact direct source without overrides",
    );
  }
  if (
    recipe.linkedAdmission &&
    (edition?.recordState !== "CURRENT" || !isDirectRecipeSource(source))
  ) {
    throw new RecipeNotApplicableError("Linked admission requires the exact direct current source");
  }
  if (
    recipe.steps[0].archiveWatch &&
    (edition?.recordState !== "CURRENT" || !isArchiveWatchSource(source))
  ) {
    throw new RecipeNotApplicableError(
      "Archive observation requires the exact direct current manual source",
    );
  }
}

// Internal DB capability only. Not a route or an ingestion-agent grant.
export async function requireRecipeAdministrator(
  db: Pick<Prisma.TransactionClient, "user">,
  actorId: string,
) {
  const actor = await db.user.findUnique({ where: { id: actorId }, select: { role: true } });
  if (actor?.role !== "ADMIN")
    throw new RecipeAdministratorRequiredError("Recipe configuration requires an administrator");
}

export function validateRecipeDraft(
  bindingInput: unknown,
  recipeInput: unknown,
  draftRevision?: number,
) {
  const { binding, recipe } = validateRecipePair(bindingInput, recipeInput);
  assertOperationalReaders(recipe);
  return { binding, recipe, revision: resolveDraftRevision(binding, recipe, draftRevision) };
}

function resolveDraftRevision(
  binding: RecipeBinding,
  recipe: { revision: number },
  draftRevision: number | undefined,
) {
  if (draftRevision === undefined && binding.revision !== recipe.revision)
    throw new RecipeTargetError("Different component revisions require an explicit draft revision");
  const revision = draftRevision ?? recipe.revision;
  if (!Number.isInteger(revision) || revision < 1 || revision > 2_147_483_647)
    throw new RecipeTargetError("Invalid draft revision");
  return revision;
}

export function validateStoredRecipeDraft(
  bindingInput: unknown,
  recipeInput: unknown,
  draftRevision?: number,
) {
  if (
    typeof recipeInput !== "object" ||
    recipeInput === null ||
    !("version" in recipeInput) ||
    recipeInput.version !== 2
  )
    return {
      kind: "declarative" as const,
      ...validateRecipeDraft(bindingInput, recipeInput, draftRevision),
    };

  const binding = recipeBinding.parse(bindingInput);
  const recipe = recipeProgram.parse(recipeInput);
  if (binding.programCpuMs && !recipe.verification)
    throw new RecipeTargetError("A CPU allowance requires independent verification");
  const verifiesChain = binding.linkedHtmlChain && recipe.verificationExecution === "perDocument";
  const optional = optionalProgramHtml(binding);
  if (optional && (recipe.verificationExecution || (optional.length === 1 && !recipe.verification)))
    throw new RecipeTargetError("Optional HTML requires a verifier over the exact documents");
  const follow = followProgramHtmlChild(binding);
  if (binding.pageSequence && (!recipe.verification || recipe.verificationExecution))
    throw new RecipeTargetError("Page sequences require verification of the full capture set");
  if (binding.ticketSupplement && (!recipe.verification || recipe.verificationExecution))
    throw new RecipeTargetError("Ticket supplements require a verifier over the exact documents");
  if (
    ((binding.registeredFetchUrl || follow) && !recipe.verification) ||
    (follow && recipe.verificationExecution)
  )
    throw new RecipeTargetError("Registered transport needs a verifier over the exact documents");
  if (
    recipe.verification &&
    ((binding.documentPaths.length !== 1 &&
      !requiredProgramHtmlChild(binding) &&
      !verifiesChain &&
      !optional) ||
      (binding.entryFetchPath && !binding.registeredFetchUrl && recipe.verificationExecution) ||
      binding.entryMaxBytes)
  )
    throw new RecipeTargetError(
      "Stored verification requires direct HTML, an approved required pair or per-document chained HTML",
    );
  const revision = resolveDraftRevision(binding, recipe, draftRevision);
  return {
    kind: "program" as const,
    binding,
    recipe,
    revision,
    programSha256: sha256Text(recipe.source),
  };
}

function assertOperationalReaders(recipe: ReturnType<typeof validateRecipePair>["recipe"]) {
  const [entry] = recipe.steps;
  if (recipe.steps.some(({ access }) => access.kind === "declared"))
    throw new RecipeTargetError("Declared document transport is available for offline parity only");
  if (entry.groupedLineup)
    throw new RecipeTargetError("Grouped lineup evidence is available for offline parity only");
  if (recipe.linkedAdmission) return;
  // Schema validation limits these profiles to one direct document and one review field.
  if (entry.organizerInterval || scopedLineupProfile(entry) || entry.archiveWatch) return;
  if (
    recipe.steps.length === 1 &&
    entry.edition.kind === "html" &&
    entry.edition.datedTitle &&
    entry.fields.lineup?.kind === "html" &&
    entry.fields.lineup.cardProof &&
    Object.keys(entry.fields).length === 1
  )
    return;
  if (
    recipe.steps.some(
      ({ linkedLineup, edition, fields: { lineup, headliners, ordinaryAdmission } }) =>
        linkedLineup ||
        ordinaryAdmission ||
        headliners ||
        (edition.kind === "html" &&
          (edition.yearAffixes || edition.datedTitle || edition.dateRange)) ||
        (lineup?.kind === "html" && (lineup.attribute || lineup.cardProof)),
    )
  ) {
    throw new RecipeTargetError("Extended HTML evidence is available for offline parity only");
  }
}
export async function registerRecipeDraft(
  db: PrismaClient,
  {
    sourceId,
    editionId,
    actorId,
    draftRevision,
    fromTemplate,
  }: {
    sourceId: string;
    editionId: string;
    actorId: string;
    draftRevision?: number;
    fromTemplate?: Prisma.InputJsonObject;
  },
  bindingInput: unknown,
  recipeInput: unknown,
) {
  const pair = validateStoredRecipeDraft(bindingInput, recipeInput, draftRevision);
  const { binding, recipe, revision } = pair;
  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, actorId);
      const source = await registeredSource(tx, sourceId);
      if (pair.kind === "program") {
        const bound = assertBoundSource(source, binding, editionId);
        if (
          (binding.registeredFetchUrl || followProgramHtmlChild(binding)) &&
          !matchesProgramSourceTransport(bound, binding)
        )
          throw new RecipeNotApplicableError(
            "Executable recipe transport differs from the registered source",
          );
      } else assertSource(source, pair, editionId);
      // Reusing a component is safe only when its source-local identity keeps the same content.
      // Keep this predicate read and the insert in the same serializable transaction.
      const conflicting = await tx.$queryRaw<{ revision: number }[]>`
        SELECT revision FROM "ImporterRecipeDraft"
        WHERE "sourceId" = ${sourceId} AND (
          (binding->>'bindingId' = ${binding.bindingId}
            AND binding->'revision' = to_jsonb(${binding.revision}::int)
            AND binding IS DISTINCT FROM ${JSON.stringify(binding)}::jsonb)
          OR (recipe->>'recipeId' = ${recipe.recipeId}
            AND recipe->'revision' = to_jsonb(${recipe.revision}::int)
            AND recipe IS DISTINCT FROM ${JSON.stringify(recipe)}::jsonb)
        )
        LIMIT 1
      `;
      if (conflicting.length)
        throw new RecipeNotApplicableError(
          "Component revision already identifies different content",
        );
      const draft = await tx.importerRecipeDraft.create({
        data: {
          sourceId,
          editionId,
          revision,
          binding,
          recipe,
        },
        select: { sourceId: true, revision: true },
      });
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "importer-recipe-operator",
          action: "importer.recipe.draft.registered",
          resourceKey: draft.sourceId,
          afterValue: {
            revision: draft.revision,
            editionId,
            ...(pair.kind === "program" && { programSha256: pair.programSha256 }),
          },
          // The selection reads `afterValue` with a strict schema. The origin of a draft never changes a run.
          ...(fromTemplate && { metadata: { template: fromTemplate } }),
        },
        select: { id: true },
      });
      return pair.kind === "program" ? { ...draft, auditId: audit.id } : draft;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

type DraftKey = { sourceId: string; revision: number };

// Historical reads use the immutable authorization captured at registration.
export async function loadStoredRecipeDraft(
  db: Pick<PrismaClient, "importerRecipeDraft">,
  key: DraftKey,
) {
  const draft = await db.importerRecipeDraft.findUnique({ where: { sourceId_revision: key } });
  if (!draft) throw new RecipeNotApplicableError("Stored recipe revision is missing");
  try {
    const pair = validateStoredRecipeDraft(draft.binding, draft.recipe, draft.revision);
    return { ...pair, editionId: draft.editionId };
  } catch (error) {
    if (error instanceof ZodError || error instanceof RecipeTargetError)
      throw new RecipeNotApplicableError("Stored recipe revision is invalid", { cause: error });
    throw error;
  }
}

async function loadRecipeDraft(db: Pick<PrismaClient, "importerRecipeDraft">, key: DraftKey) {
  const draft = await loadStoredRecipeDraft(db, key);
  if (draft.kind === "program")
    throw new RecipeNotApplicableError(
      "Executable recipe is not available on the declarative path",
    );
  return draft;
}

// A retained historical route is not permission to use it for new work.
export async function loadApplicableStoredRecipeDraft(tx: Prisma.TransactionClient, key: DraftKey) {
  const draft = await loadStoredRecipeDraft(tx, key);
  const source = await registeredSource(tx, key.sourceId);
  if (draft.kind === "program") {
    const bound = assertBoundSource(source, draft.binding, draft.editionId);
    if (
      (bound.edition?.recordState !== "CURRENT" && !bound.edition?.provenance.length) ||
      !matchesProgramSourceTransport(bound, draft.binding)
    )
      throw new RecipeNotApplicableError("Executable recipe needs an approved current source");
  } else assertSource(source, draft, draft.editionId);
  return draft;
}

export async function loadApplicableRecipeDraft(tx: Prisma.TransactionClient, key: DraftKey) {
  const draft = await loadApplicableStoredRecipeDraft(tx, key);
  if (draft.kind === "program")
    throw new RecipeNotApplicableError(
      "Executable recipe is not available on the declarative path",
    );
  return draft;
}

export async function replayRecipeDraft(
  db: Pick<PrismaClient, "importerRecipeDraft">,
  key: DraftKey,
  captures: Captures,
) {
  const { binding, recipe } = await loadRecipeDraft(db, key);
  return replayRecipe(binding, recipe, captures);
}

export async function previewRecipeDraft(
  db: Pick<PrismaClient, "importerRecipeDraft">,
  key: DraftKey,
  captures: Captures,
) {
  const draft = await loadStoredRecipeDraft(db, key);
  if (draft.kind === "declarative") return replayRecipe(draft.binding, draft.recipe, captures);
  const { result, verification } = await runProgramDraft(draft, captures);
  return { ...result, programSha256: draft.programSha256, ...(verification && { verification }) };
}

/** Prove the linked pages of the binding, then run its stored pair on the exact captured documents. */
export async function runProgramDraft(
  draft: Extract<Awaited<ReturnType<typeof loadStoredRecipeDraft>>, { kind: "program" }>,
  captures: Captures,
) {
  const chainProof =
    (draft.binding.linkedHtmlChain ||
      selectedProgramLink(draft.binding) ||
      draft.binding.pageSequence) &&
    (await proveProgramHtmlChainCaptures(draft.binding, captures));
  const input = programCaptureInput(draft.binding, captures, chainProof);
  const { runStoredProgram } = await import("../recipe-program/stored-verification.ts");
  return { ...(await runStoredProgram(draft, input)), chainProof };
}

/** Record the reviewed full scope of the existing source before a program takes it over. */
export function recordRecipeSourceAuthority(
  db: PrismaClient,
  { actorId, sourceId, revision, review: input }: DraftKey & { actorId: string; review: unknown },
) {
  const review = recipeSourceAuthorityReview.parse(input);
  const record = () =>
    db.$transaction(
      async (tx) => {
        await requireRecipeAdministrator(tx, actorId);
        const draft = await loadApplicableStoredRecipeDraft(tx, { sourceId, revision });
        const source = await registeredSource(tx, sourceId);
        if (draft.kind !== "program" || !source)
          throw new RecipeNotApplicableError(
            "Source scope requires an applicable executable revision",
          );
        if (review.fields.length === 0 && !isArchiveWatchSource(source))
          throw new RecipeNotApplicableError(
            "Archive-only source scope requires the exact direct current manual source",
          );
        const key = recipeSourceAuthorityKey(source, revision, draft);
        if (
          key.sourceSha256 !== review.sourceSha256 ||
          key.pairSha256 !== review.pairSha256 ||
          key.verificationSha256 !== review.verificationSha256
        )
          throw new RecipeNotApplicableError(
            "Source scope inventory does not match the current draft and source",
          );
        const current = await readRecipeSourceAuthority(tx, key);
        if (current && matchesSourceAuthorityReview(current.review, review))
          return { id: current.id };
        return appendRecipeSourceAuthority(tx, key, actorId, review);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  return record().catch((error: unknown) => {
    if (!isPrismaSerializationConflict(error)) throw error;
    return record();
  });
}

export async function diffRecipeDrafts(
  db: Pick<PrismaClient, "importerRecipeDraft">,
  sourceId: string,
  revisions: { before: number; after: number },
  input: PreviewCaptures,
) {
  const beforeCaptures = input.mode === "shared" ? input.captures : input.before;
  const afterCaptures = input.mode === "shared" ? input.captures : input.after;
  const [before, after] = await Promise.all([
    replayRecipeDraft(db, { sourceId, revision: revisions.before }, beforeCaptures),
    replayRecipeDraft(db, { sourceId, revision: revisions.after }, afterCaptures),
  ]);
  const changedFields = (["lineup", "organizerName"] as const).filter(
    (field) =>
      JSON.stringify(before.observations[field]?.value) !==
      JSON.stringify(after.observations[field]?.value),
  );
  return { captureMode: input.mode, before, after, changedFields };
}
