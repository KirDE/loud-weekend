import type { Prisma, PrismaClient } from "@prisma/client";

import { fingerprint } from "./agent-contract.ts";
import type { RecipeImportEvent } from "./recipes/import-event.ts";

type Database = PrismaClient | Prisma.TransactionClient;
export const DATE_REVIEW_IMPORT_EVENT_PREFIX = "import-date-review-v1-";
export const PROGRAM_CANDIDATE_EVENT_PREFIX = "import-candidate-review-v1-";
export const PROGRAM_CANDIDATE_V2_EVENT_PREFIX = "import-candidate-review-v2-";
export const PROGRAM_DIAGNOSTIC_EVENT_PREFIX = "import-candidate-diagnostic-v1-";
export const PROGRAM_ADMISSION_WARNING_EVENT_PREFIX = "import-candidate-admission-warning-v1-";
export const PROGRAM_PAGE_ROSTER_EVENT_PREFIX = "import-candidate-page-roster-v1-";
export const PROGRAM_ROSTER_EVENT_PREFIX = "import-candidate-roster-v1-";

type RecipeEventRoute = {
  profile?: RecipeImportEvent["profile"];
  decision?:
    | "warningHold"
    | "admissionWarningHold"
    | "completeCandidateHold"
    | "rosterAdditions"
    | "pageRosterAdditions"
    | "camping";
};

export function recipeEventPrefix({ profile, decision }: RecipeEventRoute = {}) {
  if (profile === "dates") return DATE_REVIEW_IMPORT_EVENT_PREFIX;
  if (profile === "candidate") {
    if (decision === "camping" || decision === "completeCandidateHold")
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
export type ImportEvent =
  | { kind: "source"; sourceId: string; attemptId: string }
  | { kind: "repair"; repairId: string }
  | RecipeImportEvent;
export function repairRetryIdentity(repairId: string, hash: string, retryAt: string): string {
  return repairId + "-" + fingerprint({ hash, retryAt });
}

export async function queueImportEvent(
  db: Database,
  identity: string,
  event: ImportEvent,
  notBefore = new Date(),
) {
  const prefix = recipeEventPrefix(event.kind === "recipe" ? event : undefined);
  const key = prefix + identity;
  // Called inside the transaction that persists the failed/reviewed attempt or repair.
  // A replay cannot reset an already delivered event.
  await db.operationalState.upsert({
    where: { key },
    create: {
      key,
      payload: { ...event, status: "pending", notBefore: notBefore.toISOString() },
    },
    update: {},
  });
}
