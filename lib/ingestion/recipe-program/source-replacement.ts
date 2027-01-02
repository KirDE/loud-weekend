import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { changeRecipeActivation, RecipeSelectionConflictError } from "../recipes/activation.ts";
import { readRecipeCatalogueContext } from "../recipes/catalogue-context.ts";
import {
  loadApplicableStoredRecipeDraft,
  recordRecipeSourceAuthority,
  requireRecipeAdministrator,
} from "../recipes/drafts.ts";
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
import { within } from "../../transaction-bridge.ts";
import { databaseOf } from "../../database.ts";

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
async function readPrevious(db: PrismaClient, sourceId: string, actorId: string) {
  return repairTransaction(db, async (tx) => {
    await requireRecipeAdministrator(await within(tx), actorId);
    const active = await tx.importerRecipeActivation.findUnique({ where: { sourceId } });
    if (!active) return null;
    const stopped =
      active.revision === null
        ? await tx.adminAuditEntry.findFirst({
            where: {
              action: recipeSelectionAction,
              resourceKey: sourceId,
              afterValue: { path: ["generation"], equals: active.generation },
            },
            select: { beforeValue: true },
          })
        : undefined;
    const last = (stopped?.beforeValue ?? active) as {
      revision: number | null;
      generation: number;
    };
    if (last.revision === null) return null;
    const draft = await loadApplicableStoredRecipeDraft(await within(tx), {
      sourceId,
      revision: last.revision,
    });
    const proof = await readProgramSelectionProof(
      await within(tx),
      sourceId,
      draft,
      last.generation,
    );
    if (!proof || !("authorityAuditId" in proof) || !proof.authorityAuditId) return null;
    const audit = await tx.adminAuditEntry.findUnique({
      where: { id: proof.authorityAuditId },
      select: { afterValue: true },
    });
    const review = recipeSourceAuthorityReview.safeParse(audit?.afterValue);
    const { authority } = proof;
    if (!("profile" in authority) || !review.success) return null;
    return { active, draft, authority, review: review.data };
  });
}

/** Return the result of a decision that was already applied, and repeat only its first check. */
async function readApplied(
  db: PrismaClient,
  { sourceId, revision, reason, decisionSha256 }: Command,
  actorId: string,
) {
  if (!decisionSha256) return null;
  const audit = await db.adminAuditEntry.findFirst({
    where: {
      action: recipeSelectionAction,
      actorId,
      resourceKey: sourceId,
      metadata: { path: ["recipeReplacement", "decisionSha256"], equals: decisionSha256 },
    },
    select: { id: true, afterValue: true },
    orderBy: { createdAt: "desc" },
  });
  const selected = audit?.afterValue as
    { revision: number; generation: number; editionId: string } | undefined;
  if (!audit || selected?.revision !== revision) return null;
  const { generation, editionId } = selected;
  const scheduled = await scheduleFirstCheck(
    db,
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
  db: PrismaClient,
  command: Command,
  actorId: string,
  requestForBinding = createNativeRecipeRequest,
) {
  await requireRecipeAdministrator(databaseOf(db), actorId);
  const applied = await readApplied(db, command, actorId);
  if (applied) return applied;
  const { sourceId, revision, reason, decisionSha256 } = command;
  const previous = await readPrevious(db, sourceId, actorId);
  if (!previous)
    return blocked("unsupportedScope", "The source has no earlier candidate recipe with a scope");
  const { active, draft: before, review } = previous;
  if (active.revision === revision)
    return blocked("replacementUnchanged", "The source already runs this revision");
  const draft = await loadApplicableStoredRecipeDraft(databaseOf(db), { sourceId, revision });
  const source = await repairTransaction(db, async (tx) =>
    readProgramSelectionSource(await within(tx), sourceId, draft),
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

  const observed = await observeRecipeDraft(databaseOf(db), draft, requestForBinding);
  if (observed.status === "refused") return blocked(observed.reason, observed.detail);
  const { input, sealed, chainProof, acquisition, expiresAt, result, verification } = observed;
  const baseline = await readRecipeCatalogueContext(
    databaseOf(db),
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

  const { id: authorityAuditId } = await recordRecipeSourceAuthority(databaseOf(db), {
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
  const registration = await db.adminAuditEntry.findFirstOrThrow({
    where: {
      action: "importer.recipe.draft.registered",
      resourceKey: sourceId,
      afterValue: { path: ["revision"], equals: revision },
    },
    select: { id: true },
  });
  const {
    sourceUrl: _url,
    festivalSlug: _slug,
    editionYear: _year,
    ...scope
  } = programAuthorityReceipt(authority);
  await changeRecipeActivation(db, {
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
        registrationAuditId: registration.id,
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
  const receipt = await readApplied(db, command, actorId);
  if (!receipt) throw new RecipeSelectionConflictError("Recipe replacement receipt disappeared");
  return receipt;
}
