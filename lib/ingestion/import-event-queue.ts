import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import type { DatabaseReader } from "../database.ts";
import { isEditionFactDecision } from "./edition-facts.ts";
import type { RecipeImportEvent } from "./recipes/import-event.ts";

export const DATE_REVIEW_IMPORT_EVENT_PREFIX = "import-date-review-v1-";
export const PROGRAM_CANDIDATE_EVENT_PREFIX = "import-candidate-review-v1-";
export const PROGRAM_CANDIDATE_V2_EVENT_PREFIX = "import-candidate-review-v2-";
export const PROGRAM_DIAGNOSTIC_EVENT_PREFIX = "import-candidate-diagnostic-v1-";
export const PROGRAM_ADMISSION_WARNING_EVENT_PREFIX = "import-candidate-admission-warning-v1-";
export const PROGRAM_PAGE_ROSTER_EVENT_PREFIX = "import-candidate-page-roster-v1-";
export const PROGRAM_ROSTER_EVENT_PREFIX = "import-candidate-roster-v1-";

/** Why an event was settled without a message. docs/import-conflict-agent.md explains each code. */
export const IMPORT_EVENT_REASONS = [
  "retired",
  "contract_mismatch",
  "attempt_missing",
  "recipe_changed",
  "source_changed",
  "superseded",
  "review_closed",
  "failure_closed",
  "catalogue_changed",
  "evidence_mismatch",
  "already_sent",
  "receiver_obsolete",
] as const;
export type ImportEventReason = (typeof IMPORT_EVENT_REASONS)[number];

type RecipeEventRoute = {
  profile?: RecipeImportEvent["profile"];
  decision?:
    | "warningHold"
    | "admissionWarningHold"
    | "completeCandidateHold"
    | "rosterAdditions"
    | "pageRosterAdditions"
    | "camping"
    | "editionFacts";
};

export function recipeEventPrefix({ profile, decision }: RecipeEventRoute = {}) {
  if (profile === "dates") return DATE_REVIEW_IMPORT_EVENT_PREFIX;
  if (profile === "candidate") {
    if (isEditionFactDecision(decision) || decision === "completeCandidateHold")
      return PROGRAM_CANDIDATE_V2_EVENT_PREFIX;
    if (decision === "admissionWarningHold") return PROGRAM_ADMISSION_WARNING_EVENT_PREFIX;
    if (decision === "pageRosterAdditions") return PROGRAM_PAGE_ROSTER_EVENT_PREFIX;
    if (decision === "rosterAdditions") return PROGRAM_ROSTER_EVENT_PREFIX;
    return decision === "warningHold"
      ? PROGRAM_DIAGNOSTIC_EVENT_PREFIX
      : PROGRAM_CANDIDATE_EVENT_PREFIX;
  }
  return "import-event-";
}
export async function queueImportEvent(
  { orm }: DatabaseReader,
  identity: string,
  event: RecipeImportEvent,
  notBefore = new Date(),
) {
  const key = recipeEventPrefix(event) + identity;
  // Called inside the transaction that persists the failed or reviewed attempt.
  // A replay cannot reset an already delivered event.
  const payload = { ...event, status: "pending", notBefore: notBefore.toISOString() };
  await orm.public.OperationalState.createAndCount([{ key, payload: payload as JsonValue }], {
    onConflict: "skip",
  });
}
