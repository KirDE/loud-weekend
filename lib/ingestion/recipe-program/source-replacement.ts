import type { Database } from "../../database.ts";
import { z } from "zod";
import { changeRecipeActivation, RecipeSelectionConflictError } from "../recipes/activation.ts";
import { readRecipeCatalogueContext } from "../recipes/catalogue-context.ts";
import {
  loadApplicableStoredRecipeDraft,
  recordRecipeSourceAuthority,
  requireRecipeAdministrator,
} from "../recipes/drafts.ts";
import { readRegistrationAuditId } from "../recipes/drafts.ts";
import { scheduleFirstCheck, scheduleFirstCheckInput } from "../recipes/early-observation.ts";
import { jsonDigest } from "../recipes/json-digest.ts";
import { createNativeRecipeRequest } from "../recipes/native-transport.ts";
import { observeRecipeDraft } from "../recipes/observe-draft.ts";
import {
  ordinaryAdmissionRefusal,
  programAuthorityReceipt,
  programCatalogueVersion,
  programPairSha256,
  programSelectionTarget,
  readProgramSelectionProof,
  readProgramSelectionSource,
  recipeSelectionAction,
} from "../recipes/program-selection.ts";
import { recipeSourceAuthorityReview } from "../recipes/source-authority.ts";
import type { RecipeProgramResult } from "./protocol.ts";
import { repairBlocked, repairTransaction, verifyRepairResult } from "./repair-case.ts";
import { factsMissingFromPages } from "./replacement-facts.ts";
import { revisedAuthority } from "./revision-case.ts";
import { writesFactsIntoCode } from "./revision-event.ts";
import { replacementUnproven } from "./unproven-detail.ts";

export const replaceRecipeInput = scheduleFirstCheckInput
  .pick({ sourceId: true, revision: true, reason: true })
  .extend({
    operation: z.literal("replaceRecipe"),
    /** The digest of the inspected plan. Without it the operation writes nothing. */
    decisionSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
  });
type Command = z.infer<typeof replaceRecipeInput>;
type RecipeProgramValue = Extract<RecipeProgramResult, { status: "parsed" }>["value"];

const blocked = (reason: string, detail: string) => ({ ...repairBlocked(reason), detail });

/** The recipe that the source runs, or the one that ran last when its checks are stopped. */
async function readPrevious(database: Database, sourceId: string, actorId: string) {
  return repairTransaction(database, async (tx) => {
    await requireRecipeAdministrator(tx, actorId);
    const { AdminAuditEntry, ImporterRecipeActivation } = tx.orm.public;
    const active = await ImporterRecipeActivation.where({ sourceId }).first();
    if (!active) return null;
    const stopped =
      active.revision === null
        ? await AdminAuditEntry.where({ action: recipeSelectionAction, resourceKey: sourceId })
            .where(({ afterValue }) =>
              tx.raw.sql`${afterValue}->'generation' = to_jsonb(${active.generation}::int)`.returns(
                "pg/bool@1",
              ),
            )
            .select("beforeValue")
            .first()
        : undefined;
    const last = (stopped?.beforeValue ?? active) as {
      revision: number | null;
      generation: number;
    };
    if (last.revision === null) return null;
    const draft = await loadApplicableStoredRecipeDraft(tx, {
      sourceId,
      revision: last.revision,
    });
    const proof = await readProgramSelectionProof(tx, sourceId, draft, last.generation);
    if (!proof || !("authorityAuditId" in proof) || !proof.authorityAuditId) return null;
    const audit = await AdminAuditEntry.where({ id: proof.authorityAuditId })
      .select("afterValue")
      .first();
    const review = recipeSourceAuthorityReview.safeParse(audit?.afterValue);
    const { authority } = proof;
    if (!("profile" in authority) || !review.success) return null;
    return { active, draft, authority, review: review.data };
  });
}

/** Return the result of a decision that was already applied, and repeat only its first check. */
async function readApplied(
  database: Database,
  { sourceId, revision, reason, decisionSha256 }: Command,
  actorId: string,
) {
  if (!decisionSha256) return null;
  const { orm, raw } = database;
  const audit = await orm.public.AdminAuditEntry.where({
    action: recipeSelectionAction,
    actorId,
    resourceKey: sourceId,
  })
    .where(({ metadata }) =>
      raw.sql`${metadata}->'recipeReplacement'->>'decisionSha256' = ${decisionSha256}`.returns(
        "pg/bool@1",
      ),
    )
    .orderBy((entry) => entry.createdAt.desc())
    .select("id", "afterValue")
    .first();
  const selected = audit?.afterValue as
    { revision: number; generation: number; editionId: string } | undefined;
  if (!audit || selected?.revision !== revision) return null;
  const { generation, editionId } = selected;
  const scheduled = await scheduleFirstCheck(
    database,
    { operation: "scheduleFirstCheck", sourceId, editionId, revision, generation, reason },
    actorId,
  ).then(
    () => true,
    (error: unknown) => {
      if (error instanceof RecipeSelectionConflictError) return false;
      throw error;
    },
  );
  return {
    status: "applied" as const,
    sourceId,
    editionId,
    revision,
    generation,
    auditId: audit.id,
    firstCheckScheduled: scheduled,
  };
}

/** The facts of a candidate without the times of this request. */
function readFacts(value: RecipeProgramValue) {
  const { candidate } = value;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return {};
  const { fetchedAt: _fetchedAt, evidence: _evidence, ...facts } = candidate;
  return facts;
}

/**
 * Replace the recipe of a source by a registered revision with the scope that was approved before. The
 * service reads the official pages itself. The caller decides on the facts that it returns, also when
 * they change a ticket status or stand on no page in a form that the service recognizes.
 */
export async function replaceSourceRecipe(
  database: Database,
  command: Command,
  actorId: string,
  requestForBinding = createNativeRecipeRequest,
) {
  await requireRecipeAdministrator(database, actorId);
  const applied = await readApplied(database, command, actorId);
  if (applied) return applied;
  const { sourceId, revision, reason, decisionSha256 } = command;
  const previous = await readPrevious(database, sourceId, actorId);
  if (!previous)
    return blocked("unsupportedScope", "The source has no earlier candidate recipe with a scope");
  const { active, draft: before, review } = previous;
  if (active.revision === revision)
    return blocked("replacementUnchanged", "The source already runs this revision");
  const draft = await loadApplicableStoredRecipeDraft(database, { sourceId, revision });
  const source = await repairTransaction(database, async (tx) =>
    readProgramSelectionSource(tx, sourceId, draft),
  );
  if (!source)
    return blocked(
      "sourceMismatch",
      "The address or edition of the draft is not that of the source",
    );
  const authority = revisedAuthority(
    { authority: { ...previous.authority, ...source.identity } },
    draft,
  );

  const observed = await observeRecipeDraft(database, draft, requestForBinding);
  if (observed.status === "refused") return blocked(observed.reason, observed.detail);
  const { input, sealed, chainProof, acquisition, expiresAt, result, verification } = observed;
  const baseline = await readRecipeCatalogueContext(
    database,
    draft.editionId,
    programCatalogueVersion(authority),
  );
  const checked = verifyRepairResult(
    draft,
    { captures: sealed.captures, baseline, chainProof },
    result,
    authority,
    verification,
  );
  if (checked.status !== "verified" || !("candidate" in checked.observation))
    return {
      ...replacementUnproven(result.value, verification, authority),
      ...("reason" in checked && { failure: checked.reason }),
    };
  const refusal = ordinaryAdmissionRefusal(draft.binding, authority, checked.observation.candidate);
  if (refusal) return blocked("selectionRefused", refusal);
  const code = ({ recipe }: typeof draft) => recipe.source + "\n" + (recipe.verification ?? "");
  if (writesFactsIntoCode(result.value, code(before), code(draft)))
    return blocked("factsWrittenIntoCode", "The programs must read every fact from the page");

  const facts = readFacts(result.value);
  const plan = {
    sourceId,
    revision,
    previousRevision: before.revision,
    generation: active.generation,
    pairSha256: programPairSha256(draft),
    facts,
    factsNotOnPage: factsMissingFromPages(result.value, input.documents, draft.binding, baseline),
    catalogue: baseline,
  };
  const currentSha256 = jsonDigest(plan);
  if (!decisionSha256)
    return {
      status: "ready" as const,
      ...plan,
      documents: sealed.captures.map(({ url, observedAt }) => ({ url, observedAt })),
      decisionSha256: currentSha256,
    };
  if (decisionSha256 !== currentSha256)
    return blocked(
      "decisionChanged",
      "The pages, the catalogue or the selection changed. Inspect again",
    );

  const { id: authorityAuditId } = await recordRecipeSourceAuthority(database, {
    sourceId,
    revision,
    actorId,
    review: {
      ...review,
      sourceSha256: source.scopeKey.sourceSha256,
      pairSha256: source.scopeKey.pairSha256,
      verificationSha256: source.scopeKey.verificationSha256,
      inventoryEvidenceSha256: currentSha256,
    },
  });
  const registrationAuditId = await readRegistrationAuditId(database, sourceId, revision);
  const {
    sourceUrl: _url,
    festivalSlug: _slug,
    editionYear: _year,
    ...scope
  } = programAuthorityReceipt(authority);
  await changeRecipeActivation(database, {
    sourceId,
    actorId,
    expectedGeneration: active.generation,
    reason,
    recipeReplacement: { decisionSha256 },
    target: programSelectionTarget.parse({
      revision,
      captures: sealed.captures,
      programEvidence: {
        version: 1,
        ...scope,
        registrationAuditId,
        authorityAuditId,
        acquisition,
        expiresAt,
        programSha256: draft.programSha256,
        manifestSha256: sealed.sha256,
        baselineSha256: jsonDigest(baseline),
        outputSha256: jsonDigest(result.value),
      },
    }),
  });
  const receipt = await readApplied(database, command, actorId);
  if (!receipt) throw new RecipeSelectionConflictError("Recipe replacement receipt disappeared");
  return receipt;
}
