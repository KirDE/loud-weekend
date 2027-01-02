import type { Prisma } from "@prisma/client";
import { validateStoredRecipeDraft } from "./drafts.ts";
import { programPairSha256, readProgramSelectionProof } from "./program-selection.ts";
import type { readSealedRecipeManifest } from "./sealed-replay.ts";
import { within } from "../../transaction-bridge.ts";

type Manifest = NonNullable<ReturnType<typeof readSealedRecipeManifest>>;
type Draft = { binding: unknown; recipe: unknown; editionId: string; revision: number };

/** Rebuild the selected lineup authority from the immutable capture, draft and selection audit. */
export async function readSealedLineupBinding(
  tx: Prisma.TransactionClient,
  sourceId: string,
  draft: Draft,
  generation: number,
  manifest: Manifest,
) {
  const outcome = manifest.programResult?.outcome;
  if (outcome?.status !== "lineup" && outcome?.status !== "lineupCards") return null;
  let decoded;
  try {
    decoded = validateStoredRecipeDraft(draft.binding, draft.recipe, draft.revision);
  } catch {
    return null;
  }
  const program = { ...decoded, editionId: draft.editionId };
  if (
    program.programSha256 !== manifest.programSha256 ||
    programPairSha256(program) !== manifest.pairSha256
  )
    return null;
  const approval = await readProgramSelectionProof(await within(tx), sourceId, program, generation);
  if (!approval) return null;
  if (outcome.status === "lineupCards" && "cardWitness" in approval.authority) {
    const dateSelector =
      outcome.dateSelector ??
      approval.authority.cardPair.recipe.steps[0].lineupCardInterval.dateSelector;
    return { binding: program.binding, dateSelector, coverage: undefined };
  }
  return outcome.status === "lineup" && "artistPathPrefix" in approval.authority
    ? { binding: program.binding, dateSelector: outcome.dateSelector, coverage: "partial" as const }
    : null;
}
