import {
  verifyProgramDateEvidence,
  type ProgramDateAuthority,
} from "../recipe-program/date-evidence.ts";
import {
  verifyProgramLineupEvidence,
  type ProgramLineupAuthority,
} from "../recipe-program/evidence.ts";
import type { RecipeProgramResult } from "../recipe-program/protocol.ts";
import type { Capture } from "./capture.ts";
import { programCaptureInput } from "./program-captures.ts";
import { RecipeReplayError, type diagnoseRecipeReplay } from "./replay.ts";
import type { RecipeBinding } from "./schema.ts";
import type { readSealedRecipeManifest } from "./sealed-replay.ts";

/** A worker-sealed historical date observation stays readable after payload cleanup. */
export function readSealedProgramDateObservation(
  manifest: ReturnType<typeof readSealedRecipeManifest>,
) {
  if (
    manifest?.version !== 3 ||
    manifest.programResult?.outcome.status !== "dates" ||
    manifest.documents.length !== 1 ||
    manifest.documents[0].format !== "html"
  )
    return;
  const { startDate, endDate, primaryStatement } = manifest.programResult.outcome;
  const [{ url, observedAt, sha256 }] = manifest.documents;
  return {
    startDate,
    endDate,
    primaryStatement,
    url,
    observedAt,
    documentSha256: sha256,
    stepId: "entry" as const,
  };
}

/** Project verified executable observations into the existing protected review input. */
export function programReviewPreview(
  { binding, recipe }: { binding: RecipeBinding; recipe: { recipeId: string; revision: number } },
  captures: readonly Capture[],
  result: RecipeProgramResult,
  authority: ProgramLineupAuthority | ProgramDateAuthority,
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
  const verified =
    "artistPathPrefix" in authority
      ? verifyProgramLineupEvidence(result.value, document, authority)
      : verifyProgramDateEvidence(result.value, document, authority);
  if (verified.status === "blocked") return verified;
  const { observation } = verified;
  const evidence =
    "evidence" in observation
      ? observation.evidence
      : {
          stepId: observation.stepId,
          documentSha256: observation.documentSha256,
          url: observation.url,
          observedAt: observation.observedAt,
        };
  const preview: ReturnType<typeof diagnoseRecipeReplay> = {
    bindingId: binding.bindingId,
    bindingRevision: binding.revision,
    recipeId: recipe.recipeId,
    recipeRevision: recipe.revision,
    editionYear: binding.editionYear,
    documents: [evidence],
    observations: "evidence" in observation ? { lineup: observation } : {},
    steps: [{ stepId: document.stepId, required: true, outcome: "collected", evidence }],
    requiredCollectionComplete: true,
  };
  return {
    status: "projected" as const,
    preview,
    ...("witnesses" in verified && {
      dateObservation: verified.observation,
      dateWitnesses: verified.witnesses,
    }),
  };
}
