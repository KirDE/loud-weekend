import {
  RECIPE_OBSERVATION_VERSION,
  type RecipeObservation,
  type RecipeObservationBatch,
} from "../recipe-observations.ts";
import { reconcileRecipeObservations } from "../recipe-reconciliation.ts";
import { sha256Text } from "./capture.ts";
import type { diagnoseRecipeReplay } from "./replay.ts";
import { RECIPE_DIAGNOSTICS_ENGINE } from "./sealed-replay.ts";

type ReplayPreview = ReturnType<typeof diagnoseRecipeReplay>;
type Proof = NonNullable<ReplayPreview["observations"]["organizerName"]>;
type Reader = Proof["editionProof"]["editionReader"];

export function recipeEvidenceLocation(
  reader: Reader,
  registeredField: string,
  matchIndex?: number,
) {
  const part =
    reader.kind === "html"
      ? reader.selector + (reader.attribute ? `@${reader.attribute}` : "")
      : JSON.stringify(reader.path);
  const suffix = matchIndex === undefined ? "" : `[${matchIndex}]`;
  const locator = `${reader.kind}:${part}${suffix}`;
  // Long JSON paths are recoverable from the same immutable recipe step and field;
  // never truncate a locator, which could alias different evidence.
  return locator.length <= 500 ? locator : `recipe:${registeredField}${suffix}`;
}

function observationEvidence(
  { evidence, editionProof }: Pick<Proof, "evidence" | "editionProof">,
  field: "lineup" | "organizerName",
  matchIndex?: number,
): RecipeObservation["evidence"] {
  return {
    stepId: evidence.stepId,
    section: editionProof.scope === "document" ? "document" : editionProof.sectionSelector,
    valueLocation: recipeEvidenceLocation(editionProof.valueReader, `fields.${field}`, matchIndex),
    editionLocation: recipeEvidenceLocation(editionProof.editionReader, "edition"),
    observedYears: [editionProof.observedYear],
  };
}

function lineupEvidence(
  lineup: NonNullable<ReplayPreview["observations"]["lineup"]>,
  matchIndex: number,
) {
  const evidence = observationEvidence(lineup, "lineup", matchIndex);
  const links = lineup.scopedLinks ?? lineup.linkedAnnouncement;
  return links
    ? {
        ...evidence,
        section: links.scope,
        valueLocation: `html:a[href=${JSON.stringify(links.items[matchIndex].href)}]`,
      }
    : evidence;
}

/** Internal preview: consume the exact sealed replay and its server-owned pin, never client-supplied claims. */
export function reconcileSealedRecipeReview({
  captureId,
  attempt,
  preview,
}: {
  captureId: string;
  attempt: { sourceId: string; editionId: string };
  preview: ReplayPreview;
}) {
  const { sourceId, editionId } = attempt;
  const { lineup, organizerName } = preview.observations;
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

  if (organizerName) {
    observations.push({
      kind: "organizer",
      value: { name: organizerName.value },
      evidence: observationEvidence(organizerName, "organizerName"),
    });
  }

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
    // Conditional admission has no child observation when the approved link is missing.
    steps: preview.steps.flatMap<RecipeObservationBatch["steps"][number]>(
      ({ stepId, required, ...step }) => {
        if (step.outcome === "notApplicable") return [];
        if (step.outcome !== "collected") return [{ stepId, required, outcome: step.outcome }];
        return [
          {
            stepId,
            required,
            outcome: step.outcome,
            capture: {
              captureId: sha256Text(JSON.stringify([captureId, step.evidence.url])),
              documentSha256: step.evidence.documentSha256,
              observedAt: step.evidence.observedAt,
            },
          },
        ];
      },
    ),
    observations,
  };
  return reconcileRecipeObservations(batch);
}
