import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { migrationDigest } from "../recipe-migration-parity.ts";
import type { Capture } from "./capture.ts";
import { programCaptureInput } from "./program-captures.ts";
import {
  readProgramSelectionProof,
  readProgramSelectionSource,
  type ProgramAuthority,
  type StoredProgramDraft,
} from "./program-selection.ts";
import {
  readRecipeSourceAuthority,
  recordsCompleteCandidateAuthority,
} from "./source-authority.ts";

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

  const oldSource = await readProgramSelectionSource(tx, sourceId, previous);
  const newSource = await readProgramSelectionSource(tx, sourceId, replacement);
  if (
    !oldSource ||
    !newSource ||
    oldSource.scopeKey.sourceSha256 !== newSource.scopeKey.sourceSha256
  )
    return;
  const oldReview = await readRecipeSourceAuthority(tx, oldSource.scopeKey);
  const newReview = await readRecipeSourceAuthority(tx, newSource.scopeKey);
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
  const { runRecipeProgram } = await import("../recipe-program/runner.ts");
  const result = await runRecipeProgram(draft.recipe.source, input);
  return result.status === "parsed" && migrationDigest(result.value) === previous.outputSha256;
}
