import type { RecipeBinding } from "./schema.ts";

/** Captured documents do not match the recipe, its binding or its evidence. */
export class RecipeReplayError extends Error {}

export function normalizeRecipeText(value: string) {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

type Evidence = { url: string; observedAt: string; documentSha256: string; stepId: string };
type HtmlReader = { kind: "html"; selector: string };

/** Names that a program lineup reader proved in one dated section of one document. */
export type LineupObservation = {
  value: string[];
  items: { value: string; matchIndex: number }[];
  evidence: Evidence;
  editionProof: {
    scope: "htmlSection";
    sectionSelector: string;
    editionReader: HtmlReader & { yearAffixes?: { before: string; after: string } };
    valueReader: HtmlReader;
    observedYear: number;
  };
  sectionProof: {
    sectionSelector: string;
    editionSelector: string;
    fieldSelector: string;
    observedYear: number;
  };
  interval: { startDate: string; endDate: string; cardCount: number; selector: string };
  scopedLinks?: {
    scope: string;
    continuation: { selector: string; text: string };
    items: { value: string; url: string; href: string }[];
  };
};

/** What one verified program run shows a reviewer. */
export type RecipePreview = {
  bindingId: string;
  bindingRevision: number;
  recipeId: string;
  recipeRevision: number;
  editionYear: number;
  lineupPage?: RecipeBinding["lineupPage"];
  documents: Evidence[];
  observations: { lineup?: LineupObservation };
  steps: { stepId: string; required: true; outcome: "collected"; evidence: Evidence }[];
  requiredCollectionComplete: true;
};
