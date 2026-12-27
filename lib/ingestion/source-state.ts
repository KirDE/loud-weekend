import type { CaptureFailure } from "./recipes/capture.ts";
import type { ProgramCaptureOutcome } from "./recipes/sealed-replay.ts";

/** What the checks of a source do. No state says that the published facts are current. */
export type SourceState =
  "retired" | "notChecked" | "deprecated" | "failing" | "paused" | "waiting" | "working";

export function sourceState(source: {
  enabled: boolean;
  claimable: boolean;
  deprecatedAt: Date | null;
  consecutiveFailures: number;
  lastAttemptAt: Date | null;
  paused?: boolean;
}): SourceState {
  if (!source.enabled) return "retired";
  if (!source.claimable) return "notChecked";
  if (source.deprecatedAt) return "deprecated";
  if (source.consecutiveFailures > 0) return "failing";
  if (source.paused) return "paused";
  return source.lastAttemptAt ? "working" : "waiting";
}

type ProgramFailure = Extract<ProgramCaptureOutcome, { status: "failed" }>["reason"];
/** The codes that a check stores as its cause. The console shows any other code as it is. */
export type CheckReason =
  | CaptureFailure["reason"]
  | ProgramFailure
  | "captureQuota"
  | "catalogueContextUnavailable"
  | "fetch_error"
  | "incompleteCollection"
  | "lineupPageMismatch"
  | "organizerPageMismatch"
  | "parser_error"
  | "recipeEditionDatesMismatch"
  | "recipeEditionDatesUnproven"
  | "selectionNotApplicable"
  | "unexpectedError"
  | "unprocessablePage";

export type SourceAction =
  | "none"
  | "wait"
  | "pageMoved"
  | "replaceSource"
  | "accessRefused"
  | "repairProgram"
  | "compareRecipe"
  | "noRecipe";

const actions: Record<Exclude<CheckReason, "http">, SourceAction> = {
  originBusy: "wait",
  originPaused: "wait",
  captureQuota: "wait",
  transport: "wait",
  deadline: "wait",
  fetch_error: "wait",
  unexpectedError: "wait",
  destinationChanged: "pageMoved",
  invalidProgram: "repairProgram",
  invalidInput: "repairProgram",
  executionFailed: "repairProgram",
  resourceLimit: "repairProgram",
  invalidOutput: "repairProgram",
  outputTooLarge: "repairProgram",
  programCandidateOutOfScope: "repairProgram",
  programCandidateEvidenceUnproven: "repairProgram",
  programCaptureMismatch: "repairProgram",
  programDateIntervalUnproven: "repairProgram",
  programLineupUnproven: "repairProgram",
  bodyTooLarge: "compareRecipe",
  catalogueContextUnavailable: "compareRecipe",
  emptyBody: "compareRecipe",
  incompleteCollection: "compareRecipe",
  invalidEncoding: "compareRecipe",
  lineupPageMismatch: "compareRecipe",
  linkEvidence: "compareRecipe",
  organizerPageMismatch: "compareRecipe",
  parser_error: "compareRecipe",
  recipeEditionDatesMismatch: "compareRecipe",
  recipeEditionDatesUnproven: "compareRecipe",
  selectionNotApplicable: "compareRecipe",
  unexpectedContentType: "compareRecipe",
  unprocessablePage: "compareRecipe",
};

function httpAction(status: number | null): SourceAction {
  if (status === 401 || status === 403 || status === 451) return "accessRefused";
  const moved = status !== null && ((status >= 300 && status < 400) || [404, 410].includes(status));
  return moved ? "pageMoved" : "wait";
}

/**
 * Name the existing operation that helps. An unknown code waits for the next check. `movable` is false
 * for a source that `moveSource` refuses: its new page has to be registered as another source.
 */
export function nextSourceAction(
  state: SourceState,
  failure: { reason: string; status: number | null } | null,
  movable: boolean,
): SourceAction {
  if (state === "notChecked") return "noRecipe";
  if (state === "working" || state === "retired") return "none";
  if (state === "paused" || state === "waiting" || !failure) return "wait";
  const { reason, status } = failure;
  const action =
    reason === "http"
      ? httpAction(status)
      : ((actions as Partial<Record<string, SourceAction>>)[reason] ?? "wait");
  return action === "pageMoved" && !movable ? "replaceSource" : action;
}
