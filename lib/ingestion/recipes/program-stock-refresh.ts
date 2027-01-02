import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { jsonDigest } from "./json-digest.ts";
import type { Capture } from "./capture.ts";
import { loadApplicableStoredRecipeDraft } from "./drafts.ts";
import { programCaptureInput } from "./program-captures.ts";
import {
  readProgramSelectionProof,
  readProgramSelectionSource,
  recipeSelectionAction,
  type ProgramAuthority,
  type StoredProgramDraft,
} from "./program-selection.ts";
import {
  readRecipeSourceAuthority,
  recordsCompleteCandidateAuthority,
} from "./source-authority.ts";
import { within } from "../../transaction-bridge.ts";

type SelectionScope = { authority: ProgramAuthority; authorityAuditId?: string };
type PreviousApproval = NonNullable<Awaited<ReturnType<typeof readProgramSelectionProof>>>;

/** This exception can only replace the witness for one ordinary stock field. */
export function programStockStylesheet({ authority }: SelectionScope) {
  if (
    "profile" in authority &&
    isDeepStrictEqual(authority.allowedFields, ["ticketStatus"]) &&
    Object.keys(authority.evidenceAuthority).length === 1
  )
    return authority.evidenceAuthority.stockStatement;
}

const historicalSelection = z.object({
  revision: z.int().positive(),
  generation: z.int().positive(),
});

/** Inactive stock sources retain the last approved evidence authority for their edition. */
export async function preservesInactiveStockAuthority(
  tx: Prisma.TransactionClient,
  sourceId: string,
  replacement: StoredProgramDraft,
  proposed: SelectionScope,
) {
  if (!programStockStylesheet(proposed)) return true;
  const [historical] = await tx.$queryRaw<{ id: string; selection: Prisma.JsonValue }[]>`
    SELECT id, "afterValue" AS selection
    FROM "AdminAuditEntry"
    WHERE action = ${recipeSelectionAction}
      AND "resourceKey" = ${sourceId}
      AND "actorLabel" = 'importer-recipe-operator' AND "actorId" IS NOT NULL
      AND "afterValue" ->> 'editionId' = ${replacement.editionId}
      AND jsonb_typeof("afterValue" #> '{programProof,authority,evidenceAuthority,stockStatement}') = 'object'
    ORDER BY "afterValue" -> 'generation' DESC, "createdAt" DESC, id DESC
    LIMIT 1
  `;
  if (!historical) return true;
  const selected = historicalSelection.safeParse(historical.selection);
  if (!selected.success) return false;
  const { revision, generation } = selected.data;
  const prior = await loadApplicableStoredRecipeDraft(await within(tx), { sourceId, revision });
  const approved = await readProgramSelectionProof(await within(tx), sourceId, prior, generation);
  return (
    !!approved &&
    approved.selectionAuditId === historical.id &&
    !!programStockStylesheet(approved) &&
    isDeepStrictEqual(approved.authority, proposed.authority)
  );
}

export async function readProgramStockStylesheetRefresh(
  tx: Prisma.TransactionClient,
  sourceId: string,
  generation: number,
  previous: StoredProgramDraft,
  approved: PreviousApproval,
  replacement: StoredProgramDraft,
  proposed: SelectionScope,
) {
  const before = programStockStylesheet(approved);
  const after = programStockStylesheet(proposed);
  if (
    !before ||
    !after ||
    before.stylesheetSha256 === after.stylesheetSha256 ||
    !("profile" in approved.authority) ||
    !("profile" in proposed.authority) ||
    !("authorityAuditId" in approved) ||
    !proposed.authorityAuditId ||
    !isDeepStrictEqual(previous.binding, replacement.binding) ||
    !isDeepStrictEqual(previous.recipe, {
      ...replacement.recipe,
      revision: previous.recipe.revision,
    }) ||
    !isDeepStrictEqual(approved.authority, {
      ...proposed.authority,
      evidenceAuthority: {
        stockStatement: { ...after, stylesheetSha256: before.stylesheetSha256 },
      },
    })
  )
    return;

  const oldSource = await readProgramSelectionSource(await within(tx), sourceId, previous);
  const newSource = await readProgramSelectionSource(await within(tx), sourceId, replacement);
  if (
    !oldSource ||
    !newSource ||
    oldSource.scopeKey.sourceSha256 !== newSource.scopeKey.sourceSha256
  )
    return;
  const oldReview = await readRecipeSourceAuthority(await within(tx), oldSource.scopeKey);
  const newReview = await readRecipeSourceAuthority(await within(tx), newSource.scopeKey);
  if (
    !oldReview ||
    !newReview ||
    oldReview.id !== approved.authorityAuditId ||
    newReview.id !== proposed.authorityAuditId ||
    oldReview.review.verificationSha256 !== undefined ||
    newReview.review.verificationSha256 !== undefined ||
    !recordsCompleteCandidateAuthority(oldReview, ["ticketStatus"]) ||
    !recordsCompleteCandidateAuthority(newReview, ["ticketStatus"]) ||
    !isDeepStrictEqual(oldReview.review.effects.toSorted(), newReview.review.effects.toSorted())
  )
    return;
  return {
    revision: previous.revision,
    generation,
    selectionAuditId: approved.selectionAuditId,
    authorityAuditId: oldReview.id,
    replacementAuthorityAuditId: newReview.id,
    manifestSha256: approved.manifestSha256,
    pairSha256: approved.pairSha256,
    stylesheetSha256: before.stylesheetSha256,
    replacementStylesheetSha256: after.stylesheetSha256,
    observedAt: approved.observedAt,
    outputSha256: approved.outputSha256,
  };
}

export type ProgramStockStylesheetRefresh = NonNullable<
  Awaited<ReturnType<typeof readProgramStockStylesheetRefresh>>
>;

/** Compare the raw program output at the predecessor's clock without relabelling fresh evidence. */
export async function matchesProgramStockStylesheetReplay(
  draft: StoredProgramDraft,
  capture: Capture,
  previous: ProgramStockStylesheetRefresh,
) {
  if (capture.observedAt <= previous.observedAt) return false;
  const input = programCaptureInput(draft.binding, [
    { ...capture, observedAt: previous.observedAt },
  ]);
  const { runnerForBinding } = await import("../recipe-program/runner.ts");
  const result = await runnerForBinding(draft.binding)(draft.recipe.source, input);
  return result.status === "parsed" && jsonDigest(result.value) === previous.outputSha256;
}
