export const RECIPE_PROGRAM_ENGINE = "quickjs-wasm-v1";
export const MAX_RECIPE_PROGRAM_BYTES = 512 * 1024;
export const MAX_RECIPE_PROGRAM_OUTPUT_BYTES = 128 * 1024;

export type RecipeProgramDocument = {
  stepId: string;
  url: string;
  format: "html" | "json";
  observedAt: string;
  body: string;
};

export type RecipeProgramInput = {
  editionYear: number;
  documents: readonly RecipeProgramDocument[];
};

export type RecipeProgramValue =
  null | boolean | number | string | RecipeProgramValue[] | RecipeProgramObject;
export type RecipeProgramObject = { [key: string]: RecipeProgramValue };

export type RecipeProgramFailure =
  | "invalidProgram"
  | "invalidInput"
  | "executionFailed"
  | "resourceLimit"
  | "invalidOutput"
  | "outputTooLarge";

export type RecipeProgramResult =
  | { status: "parsed"; value: RecipeProgramObject }
  | { status: "failed"; reason: RecipeProgramFailure };

export const programFailure = (reason: RecipeProgramFailure): RecipeProgramResult => ({
  status: "failed",
  reason,
});
