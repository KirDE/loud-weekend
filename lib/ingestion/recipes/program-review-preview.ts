import { verifyProgramCandidateEvidence } from "../recipe-program/candidate-evidence.ts";
import { verifyProgramCardLineupEvidence } from "../recipe-program/card-lineup-evidence.ts";
import { verifyProgramDateEvidence } from "../recipe-program/date-evidence.ts";
import { verifyProgramLineupEvidence } from "../recipe-program/evidence.ts";
import type { RecipeProgramDocument, RecipeProgramResult } from "../recipe-program/protocol.ts";
import { sha256Text, type Capture } from "./capture.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { programCaptureInput } from "./program-captures.ts";
import type { ProgramAuthority } from "./program-selection.ts";
import { RecipeReplayError, type diagnoseRecipeReplay } from "./replay.ts";
import type { RecipeBinding } from "./schema.ts";
import type { readSealedRecipeManifest } from "./sealed-replay.ts";

export function verifyProgramObservation(
  value: unknown,
  document: RecipeProgramDocument,
  authority: ProgramAuthority,
  baseline?: RecipeCatalogueContext | null,
):
  | ReturnType<typeof verifyProgramCardLineupEvidence>
  | ReturnType<typeof verifyProgramLineupEvidence>
  | ReturnType<typeof verifyProgramDateEvidence>
  | ReturnType<typeof verifyProgramCandidateEvidence> {
  if ("profile" in authority)
    return verifyProgramCandidateEvidence(value, document, authority, baseline);
  if ("cardWitness" in authority)
    return verifyProgramCardLineupEvidence(value, document, authority);
  if ("artistPathPrefix" in authority)
    return verifyProgramLineupEvidence(value, document, authority);
  return verifyProgramDateEvidence(value, document, authority);
}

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
  authority: ProgramAuthority,
  baseline?: RecipeCatalogueContext | null,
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
  const verified = verifyProgramObservation(result.value, document, authority, baseline);
  if (verified.status === "blocked") return verified;
  const observation = "observation" in verified ? verified.observation : undefined;
  const lineup = observation && "evidence" in observation ? observation : undefined;
  const evidence = lineup?.evidence ?? {
    stepId: document.stepId,
    documentSha256: sha256Text(document.body),
    url: document.url,
    observedAt: document.observedAt,
  };
  const preview: ReturnType<typeof diagnoseRecipeReplay> = {
    bindingId: binding.bindingId,
    bindingRevision: binding.revision,
    recipeId: recipe.recipeId,
    recipeRevision: recipe.revision,
    editionYear: binding.editionYear,
    documents: [evidence],
    observations: lineup ? { lineup } : {},
    steps: [{ stepId: evidence.stepId, required: true, outcome: "collected", evidence }],
    requiredCollectionComplete: true,
  };
  return {
    status: "projected" as const,
    preview,
    ...("witnesses" in verified && {
      dateObservation: verified.observation,
      dateWitnesses: verified.witnesses,
    }),
    ...("candidate" in verified && {
      programCandidate: {
        ...verified.candidate,
        evidence: verified.status === "verified" ? verified.verifiedEvidence : [],
      },
      diagnostic: verified.status === "diagnostic",
    }),
  };
}
