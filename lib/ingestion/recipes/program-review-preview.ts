import { verifyProgramCandidateEvidence } from "../recipe-program/candidate-evidence.ts";
import { verifyProgramCardLineupEvidence } from "../recipe-program/card-lineup-evidence.ts";
import { verifyProgramDateEvidence } from "../recipe-program/date-evidence.ts";
import { verifyProgramLineupEvidence } from "../recipe-program/evidence.ts";
import type { RecipeProgramDocument, RecipeProgramResult } from "../recipe-program/protocol.ts";
import { sha256Text, type Capture } from "./capture.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import {
  validNativeProgramCount,
  programCaptureInput,
  type ProgramHtmlChainProof,
} from "./program-captures.ts";
import type { ProgramAuthority } from "./program-selection.ts";
import { RecipeReplayError, type diagnoseRecipeReplay } from "./replay.ts";
import type { RecipeBinding } from "./schema.ts";
import type { readSealedRecipeManifest } from "./sealed-replay.ts";

export function verifyProgramDocuments(
  value: unknown,
  documents: readonly RecipeProgramDocument[],
  authority: ProgramAuthority,
  baseline: RecipeCatalogueContext | null | undefined,
  binding: RecipeBinding,
  verification?: RecipeProgramResult,
) {
  return verifyProgramObservation(
    value,
    documents[0],
    authority,
    baseline,
    documents[1],
    binding.entryMaxBytes,
    verification,
    binding,
    documents[2],
    documents.slice(3),
  );
}

export function verifyProgramObservation(
  value: unknown,
  document: RecipeProgramDocument,
  authority: ProgramAuthority,
  baseline?: RecipeCatalogueContext | null,
  child?: RecipeProgramDocument,
  entryMaxBytes?: number,
  verification?: RecipeProgramResult,
  binding?: RecipeBinding,
  terminal?: RecipeProgramDocument,
  remaining: readonly RecipeProgramDocument[] = [],
):
  | ReturnType<typeof verifyProgramCardLineupEvidence>
  | ReturnType<typeof verifyProgramLineupEvidence>
  | ReturnType<typeof verifyProgramDateEvidence>
  | ReturnType<typeof verifyProgramCandidateEvidence> {
  if ("profile" in authority)
    return verifyProgramCandidateEvidence(
      value,
      document,
      authority,
      baseline,
      child,
      entryMaxBytes,
      verification,
      binding,
      terminal,
      remaining,
    );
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
  verification?: RecipeProgramResult,
  chainProof?: ProgramHtmlChainProof,
) {
  if (
    !validNativeProgramCount(binding, captures.length) ||
    binding.editionYear !== authority.editionYear
  )
    return { status: "blocked" as const, reason: "programCaptureMismatch" as const };
  if (result.status !== "parsed")
    return { status: "blocked" as const, reason: "replayUnavailable" as const };

  let documents;
  try {
    documents = programCaptureInput(binding, captures, chainProof).documents;
  } catch (error) {
    if (!(error instanceof RecipeReplayError)) throw error;
    return { status: "blocked" as const, reason: "programCaptureMismatch" as const };
  }
  const [document] = documents;
  const verified = verifyProgramDocuments(
    result.value,
    documents,
    authority,
    baseline,
    binding,
    verification,
  );
  if (verified.status === "blocked") return verified;
  const observation = "observation" in verified ? verified.observation : undefined;
  const lineup = observation && "evidence" in observation ? observation : undefined;
  const evidence = lineup?.evidence ?? {
    stepId: document.stepId,
    documentSha256: sha256Text(document.body),
    url: document.url,
    observedAt: document.observedAt,
  };
  const retainedEvidence = [evidence];
  for (const linked of documents.slice(1))
    retainedEvidence.push({
      stepId: linked.stepId,
      documentSha256: sha256Text(linked.body),
      url: linked.url,
      observedAt: linked.observedAt,
    });
  const preview: ReturnType<typeof diagnoseRecipeReplay> = {
    bindingId: binding.bindingId,
    bindingRevision: binding.revision,
    recipeId: recipe.recipeId,
    recipeRevision: recipe.revision,
    editionYear: binding.editionYear,
    documents: retainedEvidence,
    observations: lineup ? { lineup } : {},
    steps: retainedEvidence.map((item) => ({
      stepId: item.stepId,
      required: true,
      outcome: "collected",
      evidence: item,
    })),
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
    ...("sourceCredits" in verified && { sourceCredits: verified.sourceCredits }),
    ...("announcementInterval" in verified && {
      announcementInterval: verified.announcementInterval,
      creationEvidence: verified.creationEvidence,
    }),
  };
}
