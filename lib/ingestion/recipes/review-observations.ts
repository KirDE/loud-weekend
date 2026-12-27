import {
  RECIPE_OBSERVATION_VERSION,
  type RecipeObservation,
  type RecipeObservationBatch,
} from "../recipe-observations.ts";
import { reconcileRecipeObservations } from "../recipe-reconciliation.ts";
import { sha256Text } from "./capture.ts";
import type { LineupObservation, RecipePreview } from "./replay.ts";

// Stored approval evidence carries this value.
const RECIPE_DIAGNOSTICS_ENGINE = "recipe-diagnostics-v1";

function lineupEvidence(
  { evidence, editionProof, scopedLinks }: LineupObservation,
  matchIndex: number,
): RecipeObservation["evidence"] {
  const { editionReader, valueReader, sectionSelector, observedYear } = editionProof;
  return {
    stepId: evidence.stepId,
    section: scopedLinks?.scope ?? sectionSelector,
    valueLocation: scopedLinks
      ? `html:a[href=${JSON.stringify(scopedLinks.items[matchIndex].href)}]`
      : `html:${valueReader.selector}[${matchIndex}]`,
    editionLocation: `html:${editionReader.selector}`,
    observedYears: [observedYear],
  };
}

/** Internal preview: consume the exact sealed replay and its server-owned pin, never client-supplied claims. */
export function reconcileSealedRecipeReview({
  captureId,
  attempt,
  preview,
}: {
  captureId: string;
  attempt: { sourceId: string; editionId: string };
  preview: RecipePreview;
}) {
  const { sourceId, editionId } = attempt;
  const { lineup } = preview.observations;
  // A text match inside the pinned roster is not independent global artist identity proof.
  // Keep each occurrence reviewable; never invent additions, removals, complete rosters or billing.
  const observations: RecipeObservation[] =
    lineup?.items.map(({ value, matchIndex }) => ({
      kind: "artist",
      assertion: "announced",
      value: {
        billingText: value,
        identity: { status: "unresolved" },
        billingClaim: "unspecified",
      },
      evidence: lineupEvidence(lineup, matchIndex),
    })) ?? [];

  const batch: RecipeObservationBatch = {
    version: RECIPE_OBSERVATION_VERSION,
    context: {
      sourceId,
      editionId,
      expectedYear: preview.editionYear,
      bindingRevisionId: sha256Text(
        JSON.stringify([sourceId, preview.bindingId, preview.bindingRevision]),
      ),
      recipeRevisionId: sha256Text(
        JSON.stringify([sourceId, preview.recipeId, preview.recipeRevision]),
      ),
      engineVersion: RECIPE_DIAGNOSTICS_ENGINE,
    },
    steps: preview.steps.map(({ stepId, required, outcome, evidence }) => ({
      stepId,
      required,
      outcome,
      capture: {
        captureId: sha256Text(JSON.stringify([captureId, evidence.url])),
        documentSha256: evidence.documentSha256,
        observedAt: evidence.observedAt,
      },
    })),
    observations,
  };
  return reconcileRecipeObservations(batch);
}
