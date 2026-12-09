import {
  verifyProgramLineupEvidence,
  type ProgramLineupAuthority,
} from "../recipe-program/evidence.ts";
import type { RecipeProgramResult } from "../recipe-program/protocol.ts";
import type { Capture } from "./capture.ts";
import { programCaptureInput } from "./program-captures.ts";
import { RecipeReplayError, type diagnoseRecipeReplay } from "./replay.ts";
import type { RecipeBinding } from "./schema.ts";

/** Project verified executable observations into the existing protected lineup review input. */
export function programReviewPreview(
  { binding, recipe }: { binding: RecipeBinding; recipe: { recipeId: string; revision: number } },
  captures: readonly Capture[],
  result: RecipeProgramResult,
  authority: ProgramLineupAuthority,
) {
  if (
    binding.documentPaths.length !== 1 ||
    captures.length !== 1 ||
    binding.editionYear !== authority.editionYear
  )
    return { status: "blocked" as const, reason: "programCaptureMismatch" as const };
  if (result.status !== "parsed")
    return { status: "blocked" as const, reason: "replayUnavailable" as const };

  let document;
  try {
    [document] = programCaptureInput(binding, captures).documents;
  } catch (error) {
    if (!(error instanceof RecipeReplayError)) throw error;
    return { status: "blocked" as const, reason: "programCaptureMismatch" as const };
  }
  const verified = verifyProgramLineupEvidence(result.value, document, authority);
  if (verified.status === "blocked") return verified;
  const { observation: lineup } = verified;
  const { evidence } = lineup;
  const preview: ReturnType<typeof diagnoseRecipeReplay> = {
    bindingId: binding.bindingId,
    bindingRevision: binding.revision,
    recipeId: recipe.recipeId,
    recipeRevision: recipe.revision,
    editionYear: binding.editionYear,
    documents: [evidence],
    observations: { lineup },
    steps: [{ stepId: document.stepId, required: true, outcome: "collected", evidence }],
    requiredCollectionComplete: true,
  };
  return { status: "projected" as const, preview };
}
