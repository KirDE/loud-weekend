import { MAX_RECIPE_PROGRAM_BYTES } from "../program-budgets.ts";
export {
  MAX_RECIPE_PROGRAM_BYTES,
  MAX_SEQUENCE_PAGES,
  PROGRAM_PAGE_BYTES as SEQUENCE_PAGE_BYTES,
  SEQUENCE_BODY_BYTES,
  PROGRAM_WALL_MS,
} from "../program-budgets.ts";
export const RECIPE_PROGRAM_ENGINE = "quickjs-wasm-v1";
export const MAX_RECIPE_PROGRAM_OUTPUT_BYTES = 128 * 1024;
// This literal is part of registered bindings and their digests. Keep it stable across budget changes.
export const EXTENDED_PROGRAM_CPU_MS = 1_500;
export const PROGRAM_CPU_MS = EXTENDED_PROGRAM_CPU_MS;

export function isRecipeProgramSource(source: unknown): source is string {
  return (
    typeof source === "string" &&
    source.length <= MAX_RECIPE_PROGRAM_BYTES &&
    source.isWellFormed() &&
    !source.includes("\0") &&
    Buffer.byteLength(source, "utf8") <= MAX_RECIPE_PROGRAM_BYTES &&
    Boolean(source.trim())
  );
}

export type RecipeProgramDocument = {
  stepId: string;
  url: string;
  format: "html" | "json" | "text";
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

export const programFailureReason = z.enum([
  "invalidProgram",
  "invalidInput",
  "executionFailed",
  "resourceLimit",
  "invalidOutput",
  "outputTooLarge",
]);
const programResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("parsed"), value: z.record(z.string(), z.json()) }),
  z.strictObject({ status: z.literal("failed"), reason: programFailureReason }),
]);
export type RecipeProgramFailure = z.infer<typeof programFailureReason>;
export type RecipeProgramResult = z.infer<typeof programResult>;

export const MAX_SERIALIZED_RESULT_BYTES = MAX_RECIPE_PROGRAM_OUTPUT_BYTES + 128;
const capturedProgramResult = z.union([
  z.strictObject({ result: programResult, verification: programResult }),
  programResult.transform((result) => ({ result, verification: undefined })),
]);

function capturePayloadFits(serialized: string) {
  return (
    serialized.length <= MAX_SERIALIZED_RESULT_BYTES &&
    Buffer.byteLength(serialized, "utf8") <= MAX_SERIALIZED_RESULT_BYTES
  );
}

type CapturedProgramPair = { result: RecipeProgramResult; verification?: RecipeProgramResult };

export function serializeCapturedProgramResult({ result, verification }: CapturedProgramPair) {
  const serialized = JSON.stringify(verification ? { result, verification } : result);
  return capturePayloadFits(serialized) ? serialized : null;
}

export function boundCapturedProgramResult(
  result: RecipeProgramResult,
  verification?: RecipeProgramResult,
): CapturedProgramPair {
  const capture = { result, verification };
  return serializeCapturedProgramResult(capture) === null
    ? { result: programFailure("outputTooLarge") }
    : capture;
}

export function readCapturedProgramResult(serialized: string) {
  if (!capturePayloadFits(serialized)) return null;
  try {
    const result = capturedProgramResult.safeParse(JSON.parse(serialized));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export const programFailure = (reason: RecipeProgramFailure): RecipeProgramResult => ({
  status: "failed",
  reason,
});
import { z } from "zod";
