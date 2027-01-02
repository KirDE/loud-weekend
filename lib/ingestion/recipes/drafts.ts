import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import { hiddenEditionField } from "../../catalog/new-edition.ts";
import type { Database, DatabaseReader } from "../../database.ts";
import { isPrismaSerializationConflict } from "../../prisma-errors.ts";
import { sha256Text, type Capture } from "./capture.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
  requiredProgramHtmlChild,
} from "./program-captures.ts";
import {
  RecipeTargetError,
  followProgramHtmlChild,
  optionalProgramHtml,
  readsModuleScript,
  selectedProgramLink,
  recipeBinding,
  recipeEntryFetchUrl,
  recipeProgram,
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

export type Captures = readonly Capture[];

export type PreviewCaptures =
  | { mode: "shared"; captures: Captures }
  | { mode: "per-revision"; before: Captures; after: Captures };

export function registeredSource(reader: DatabaseReader, id: string) {
  return reader.orm.public.FestivalSource.where({ id })
    .include("edition", (edition) =>
      edition
        .select("year", "festivalId", "recordState")
        // Set only while a new festival waits for its first observation.
        .include("provenance", (fact) => fact.where({ field: hiddenEditionField }).select("id")),
    )
    .first();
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
    strategies: readonly (string | null)[] | null;
    parserKey: string | null;
  },
) {
  return (
    isDirectRecipeSource(source) &&
    source.parserKey === "manual_review" &&
    source.strategies?.length === 1 &&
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

// Internal DB capability only. Not a route or an ingestion-agent grant.
export async function requireRecipeAdministrator(reader: DatabaseReader, actorId: string) {
  const actor = await reader.orm.public.User.where({ id: actorId }).select("role").first();
  if (actor?.role !== "ADMIN")
    throw new RecipeAdministratorRequiredError("Recipe configuration requires an administrator");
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

/** A stored draft of the retired declarative format. It is history that no operation can run. */
export const isDeclarativeRecipe = (recipe: unknown) =>
  typeof recipe === "object" && recipe !== null && "version" in recipe && recipe.version === 1;

export function validateStoredRecipeDraft(
  bindingInput: unknown,
  recipeInput: unknown,
  draftRevision?: number,
) {
  if (isDeclarativeRecipe(recipeInput))
    throw new RecipeTargetError(
      "Declarative recipes are retired: they stay readable as history, but only a stored program can run",
    );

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
    binding,
    recipe,
    revision,
    programSha256: sha256Text(recipe.source),
  };
}

export async function registerRecipeDraft(
  database: Database,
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
    fromTemplate?: JsonValue;
  },
  bindingInput: unknown,
  recipeInput: unknown,
) {
  const { binding, recipe, revision, programSha256 } = validateStoredRecipeDraft(
    bindingInput,
    recipeInput,
    draftRevision,
  );
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, ImporterRecipeDraft } = tx.orm.public;
      await requireRecipeAdministrator(tx, actorId);
      const source = await registeredSource(tx, sourceId);
      const bound = assertBoundSource(source, binding, editionId);
      if (
        (binding.registeredFetchUrl || followProgramHtmlChild(binding)) &&
        !matchesProgramSourceTransport(bound, binding)
      )
        throw new RecipeNotApplicableError(
          "Executable recipe transport differs from the registered source",
        );
      // Reusing a component is safe only when its source-local identity keeps the same content.
      // Keep this predicate read and the insert in the same serializable transaction.
      const sameIdentity = tx.raw.sql`
        SELECT revision FROM "ImporterRecipeDraft"
        WHERE "sourceId" = ${sourceId} AND (
          (binding->>'bindingId' = ${binding.bindingId}::text
            AND binding->'revision' = to_jsonb(${binding.revision}::int)
            AND binding IS DISTINCT FROM ${JSON.stringify(binding)}::jsonb)
          OR (recipe->>'recipeId' = ${recipe.recipeId}::text
            AND recipe->'revision' = to_jsonb(${recipe.revision}::int)
            AND recipe IS DISTINCT FROM ${JSON.stringify(recipe)}::jsonb)
        )
        LIMIT 1`;
      const conflicting = await tx.query(
        sameIdentity.returnsRow({ revision: "pg/int4@1" }).build(),
      );
      if (conflicting.length)
        throw new RecipeNotApplicableError(
          "Component revision already identifies different content",
        );
      await ImporterRecipeDraft.create({ sourceId, editionId, revision, binding, recipe });
      const { id: auditId } = await AdminAuditEntry.select("id").create({
        actorId,
        actorLabel: "importer-recipe-operator",
        action: recipeRegistrationAction,
        resourceKey: sourceId,
        afterValue: { revision, editionId, programSha256 },
        // The selection reads `afterValue` with a strict schema. The origin of a draft never changes a run.
        ...(fromTemplate && { metadata: { template: fromTemplate } }),
      });
      return { sourceId, revision, auditId };
    },
    { isolationLevel: "Serializable" },
  );
}

export const recipeRegistrationAction = "importer.recipe.draft.registered";
type DraftKey = { sourceId: string; revision: number };

// Historical reads use the immutable authorization captured at registration.
export async function loadStoredRecipeDraft(reader: DatabaseReader, key: DraftKey) {
  const draft = await reader.orm.public.ImporterRecipeDraft.where(key).first();
  if (!draft) throw new RecipeNotApplicableError("Stored recipe revision is missing");
  try {
    const pair = validateStoredRecipeDraft(draft.binding, draft.recipe, draft.revision);
    return { ...pair, editionId: draft.editionId };
  } catch (error) {
    if (error instanceof RecipeTargetError)
      throw new RecipeNotApplicableError(error.message, { cause: error });
    if (error instanceof ZodError)
      throw new RecipeNotApplicableError("Stored recipe revision is invalid", { cause: error });
    throw error;
  }
}

// A retained historical route is not permission to use it for new work.
export async function loadApplicableStoredRecipeDraft(tx: DatabaseReader, key: DraftKey) {
  const draft = await loadStoredRecipeDraft(tx, key);
  const source = await registeredSource(tx, key.sourceId);
  const bound = assertBoundSource(source, draft.binding, draft.editionId);
  if (
    (bound.edition?.recordState !== "CURRENT" && !bound.edition?.provenance.length) ||
    !matchesProgramSourceTransport(bound, draft.binding)
  )
    throw new RecipeNotApplicableError("Executable recipe needs an approved current source");
  return draft;
}

export async function previewRecipeDraft(
  reader: DatabaseReader,
  key: DraftKey,
  captures: Captures,
) {
  const draft = await loadStoredRecipeDraft(reader, key);
  const { result, verification } = await runProgramDraft(draft, captures);
  return { ...result, programSha256: draft.programSha256, ...(verification && { verification }) };
}

/** Prove the linked pages of the binding, then run its stored pair on the exact captured documents. */
export async function runProgramDraft(
  draft: Awaited<ReturnType<typeof loadStoredRecipeDraft>>,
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
  database: Database,
  { actorId, sourceId, revision, review: input }: DraftKey & { actorId: string; review: unknown },
) {
  const review = recipeSourceAuthorityReview.parse(input);
  const record = () =>
    database.transaction(
      async (tx) => {
        await requireRecipeAdministrator(tx, actorId);
        const draft = await loadApplicableStoredRecipeDraft(tx, { sourceId, revision });
        const source = await registeredSource(tx, sourceId);
        if (!source)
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
        if (current && matchesSourceAuthorityReview(current.review, review)) {
          // Another administrator confirms the pair with an entry of their own. An active selection keeps its entry.
          const active = await tx.orm.public.ImporterRecipeActivation.where({ sourceId }).first();
          if (current.actorId === actorId || active?.revision === revision)
            return { id: current.id };
        }
        return appendRecipeSourceAuthority(tx, key, actorId, review);
      },
      { isolationLevel: "Serializable" },
    );
  return record().catch((error: unknown) => {
    if (!isPrismaSerializationConflict(error)) throw error;
    return record();
  });
}

/** The audit entry of a registered revision, which a selection names as its evidence. */
export async function readRegistrationAuditId(
  { orm, raw }: DatabaseReader,
  sourceId: string,
  revision: number,
) {
  const { id } = await orm.public.AdminAuditEntry.where({
    action: recipeRegistrationAction,
    resourceKey: sourceId,
  })
    .where(({ afterValue }) =>
      raw.sql`${afterValue}->'revision' = to_jsonb(${revision}::int)`.returns("pg/bool@1"),
    )
    .select("id")
    .firstOrThrow();
  return id;
}
