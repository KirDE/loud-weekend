import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { claimableSource } from "./due-health.ts";
import { caseAction } from "./recipe-program/repair-case.ts";
import { archiveFailureAction } from "./recipes/archive-watch-attempts.ts";
import { METRICS_RETENTION_MS } from "./recipes/attempt-cost.ts";
import { RECIPE_WORKER_LABEL } from "./recipes/capture-store.ts";
import { collectionFailureAction } from "./recipes/due-worker.ts";
import { nativeProgramFailureAction } from "./recipes/program-repair-event.ts";
import { recipeSelectionAction } from "./recipes/program-selection.ts";
import {
  dateApprovalAction,
  lineupApprovalAction,
  linkedAdmissionApprovalAction,
  organizerApprovalAction,
  rejectionAction,
} from "./recipes/review-receipt.ts";
import { recipeSourceAuthorityAction } from "./recipes/source-authority.ts";
import { sourceRegisterAction } from "./recipes/source-move.ts";
import type { MaintenanceEvent } from "./source-maintenance-items.ts";
import { maintenanceRecord, sourceMaintenanceAction } from "./source-maintenance.ts";
import { summarizeSourceMetrics, type MetricRevision, type MetricRun } from "./source-metrics.ts";

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 90;
/** About 125 runs per day over the whole retention. More runs make the report incomplete, not slow. */
const MAX_RUNS = 50_000;
const datesAcknowledged = "ingestion.recipe.acknowledge-dates";
const failureActions = [archiveFailureAction, collectionFailureAction, nativeProgramFailureAction];

const day = z.iso.date();
export const metricsQuery = z.strictObject({ from: day.optional(), to: day.optional() });

/** Whole UTC days, `to` included. Null when the days are reversed or older than the retention. */
export function metricsWindow({ from, to }: z.infer<typeof metricsQuery>, now: Date) {
  const end = Math.min(to ? Date.parse(to) + DAY_MS : Infinity, now.getTime());
  const start = from ? Date.parse(from) : end - DEFAULT_DAYS * DAY_MS;
  return start < end && start >= now.getTime() - METRICS_RETENTION_MS
    ? { from: new Date(start), to: new Date(end) }
    : null;
}

/** A missing cost, attempt or candidate leaves its columns null: check finishedAt and the IDs first. */
type RunRow = {
  pinId: string;
  sourceId: string;
  revision: number;
  claimedAt: Date;
  current: boolean | null;
  finishedAt: Date | null;
  outcome: string;
  reason: string | null;
  requests: number;
  responseBytes: number;
  attemptId: string | null;
  status: string;
  partial: boolean;
  endedAt: Date;
  durationMs: number;
  candidateId: string | null;
  reviewState: string;
  reviewedAt: Date | null;
  reviewedEdition: boolean | null;
  provedEdition: boolean | null;
  captureExpiresAt: Date;
  evidence: string[];
};
type AuditRow = {
  action: string;
  sourceId: string;
  target: string | null;
  pinId: string | null;
  at: Date;
  revision: number | null;
  maintenance: unknown;
  rejection: string | null;
  changed: string[];
};

/** Live claims only: a capture that an administrator recorded for a replay does not join here. */
const readRuns = (tx: Prisma.TransactionClient, since: Date) => tx.$queryRaw<RunRow[]>`
  SELECT pin.id AS "pinId", pin."sourceId", pin.revision, pin."claimedAt",
    draft."editionId" = source."editionId" AND attempt."requestedUrl" = source.url AS current,
    cost."finishedAt", cost.outcome, cost.reason, cost.requests, cost."responseBytes",
    attempt.id AS "attemptId", attempt.status::text, attempt.error IS NOT NULL AS partial,
    attempt."endedAt", attempt."durationMs", capture."expiresAt" AS "captureExpiresAt",
    candidate.id AS "candidateId", candidate."reviewState"::text, candidate."reviewedAt",
    candidate."sourceYear" = edition.year AS "reviewedEdition",
    candidate.normalized->'observedEditionYears' = jsonb_build_array(edition.year) AS "provedEdition",
    ARRAY(
      SELECT DISTINCT evidence.field FROM "IngestionEvidence" evidence
      WHERE evidence."candidateId" = candidate.id
    ) AS evidence
  FROM "RecipeAttemptPin" pin
  JOIN "FestivalSource" source ON source.id = pin."sourceId"
  JOIN "ImporterRecipeDraft" draft
    ON draft."sourceId" = pin."sourceId" AND draft.revision = pin.revision
  LEFT JOIN "FestivalEdition" edition ON edition.id = draft."editionId"
  LEFT JOIN "RecipeAttemptCost" cost ON cost."attemptPinId" = pin.id
  LEFT JOIN "ImporterRecipeCaptureRun" capture
    ON capture."attemptPinId" = pin.id AND capture."recordedBy" = ${RECIPE_WORKER_LABEL}
  LEFT JOIN "IngestionAttempt" attempt ON attempt."recipeCaptureId" = capture.id
  LEFT JOIN "IngestionCandidate" candidate ON candidate."attemptId" = attempt.id
  WHERE pin."claimedAt" >= (${since.toISOString()}::timestamptz AT TIME ZONE 'UTC')
  ORDER BY pin."claimedAt" DESC, pin.id DESC
  LIMIT ${MAX_RUNS + 1}
`;

/** Selection reasons, actors and addresses stay in the audit. Only typed values leave this query. */
const readAudits = (tx: Prisma.TransactionClient, since: Date) => tx.$queryRaw<AuditRow[]>`
  SELECT action, "resourceKey" AS "sourceId", target, "createdAt" AS at,
    metadata->>'attemptPinId' AS "pinId",
    "afterValue"->'revision' AS revision, metadata->'maintenance' AS maintenance,
    metadata->'intent'->>'reason' AS rejection,
    ARRAY(SELECT jsonb_path_query("metadata", '$.changes[*].field') #>> '{}') AS changed
  FROM "AdminAuditEntry"
  WHERE "createdAt" >= (${since.toISOString()}::timestamptz AT TIME ZONE 'UTC')
    AND action IN (${Prisma.join([
      sourceRegisterAction,
      caseAction,
      sourceMaintenanceAction,
      recipeSelectionAction,
      datesAcknowledged,
      organizerApprovalAction,
      lineupApprovalAction,
      dateApprovalAction,
      linkedAdmissionApprovalAction,
      rejectionAction,
      ...failureActions,
    ])})
  ORDER BY "createdAt", id
`;

/** The binding stays in the database. The report needs its kind and whether it changed. */
const readRevisions = (tx: Prisma.TransactionClient) => tx.$queryRaw<
  (MetricRevision & { bindingMd5: string })[]
>`
  SELECT draft."sourceId", draft.revision, scope.fields,
    md5((draft.binding - 'bindingId' - 'revision')::text) AS "bindingMd5",
    CASE
      WHEN draft.binding->'pageSequence' IS NOT NULL THEN 'pageSequence'
      WHEN draft.binding->'ticketSupplement' IS NOT NULL THEN 'ticketPages'
      WHEN coalesce(draft.binding->'linkedHtml', draft.binding->'linkedHtmlChain',
        draft.binding->'linkedText') IS NOT NULL
        OR jsonb_array_length(draft.binding->'documentPaths') > 1 THEN 'linkedPages'
      ELSE 'singlePage'
    END AS pattern
  FROM "ImporterRecipeDraft" draft
  LEFT JOIN LATERAL (
    SELECT audit."afterValue"->'fields' AS fields FROM "AdminAuditEntry" audit
    WHERE audit."resourceKind" IS NULL AND audit."resourceKey" = draft."sourceId"
      AND audit.action = ${recipeSourceAuthorityAction} AND audit."actorId" IS NOT NULL
      AND audit.metadata->'revision' = to_jsonb(draft.revision)
    ORDER BY audit."createdAt" DESC LIMIT 1
  ) scope ON true
`;

const dates = ["startDate", "endDate"];
/** Decisions without stored field evidence. Unchanged tickets of a linked page leave no proof. */
const decidedFields: Record<string, (changed: string[]) => string[]> = {
  [datesAcknowledged]: () => dates,
  [dateApprovalAction]: () => dates,
  [organizerApprovalAction]: () => ["organizer"],
  [lineupApprovalAction]: () => ["lineup"],
  [linkedAdmissionApprovalAction]: (changed) => [...dates, ...changed],
};

function indexAudits(audits: AuditRow[]) {
  const decided = new Map<string | null, string[]>();
  const conflicts = new Set<string | null>();
  const failedAt = new Map<string | null, Date>();
  for (const { action, target, pinId, at, changed, rejection } of audits) {
    if (action in decidedFields) decided.set(target, decidedFields[action](changed));
    if (rejection === "conflictingEvidence") conflicts.add(target);
    if (failureActions.includes(action)) failedAt.set(pinId, at);
  }
  return { decided, conflicts, failedAt };
}
type AuditIndex = ReturnType<typeof indexAudits>;

/** The rule of the public source check, applied to each field. A partial run keeps what it proved. */
function verifiedFields(row: RunRow, { decided }: AuditIndex) {
  if (!row.attemptId) return [];
  if (!row.candidateId) return decided.get(row.attemptId) ?? [];
  if (row.status !== "REVIEW")
    return row.provedEdition && row.reviewState !== "REJECTED" ? row.evidence : [];
  if (!row.reviewedEdition || !["APPROVED", "PUBLISHED"].includes(row.reviewState)) return [];
  return row.evidence.length ? row.evidence : (decided.get(row.candidateId) ?? []);
}

/** Most failed runs store no attempt. Their audit entry has the same end time. */
function attemptOf(row: RunRow, { failedAt }: AuditIndex): MetricRun["attempt"] {
  const { attemptId, status, partial, endedAt, durationMs, claimedAt } = row;
  if (attemptId) return { status, partial, endedAt, durationMs };
  const failed = failedAt.get(row.pinId);
  return failed
    ? {
        status: "FAILED",
        partial: false,
        endedAt: failed,
        durationMs: failed.getTime() - claimedAt.getTime(),
      }
    : null;
}

function toRun(row: RunRow, audits: AuditIndex): MetricRun {
  const { sourceId, revision, claimedAt, finishedAt, outcome, reason } = row;
  const { requests, responseBytes, candidateId, reviewedAt, captureExpiresAt } = row;
  return {
    sourceId,
    revision,
    claimedAt,
    current: row.current === true,
    cost: finishedAt && { finishedAt, outcome, reason, requests, responseBytes },
    attempt: attemptOf(row, audits),
    verifiedFields: verifiedFields(row, audits),
    review: candidateId
      ? {
          state: row.reviewState,
          reviewedAt,
          captureExpiresAt,
          conflicting: audits.conflicts.has(candidateId),
        }
      : null,
  };
}

function toMaintenance(audits: AuditRow[], bindings: Map<string, string>) {
  const selected = new Map<string, string | undefined>();
  return audits.flatMap(({ action, sourceId, at, revision, maintenance }): MaintenanceEvent[] => {
    const event = { sourceId, at };
    const started = { ...event, type: "started" as const, needsChange: false };
    if (action === sourceRegisterAction)
      return [{ ...started, kind: "onboarding", reason: "newSource" }];
    if (action === caseAction) return [{ ...started, kind: "repair", reason: "parserFailed" }];
    if (action === recipeSelectionAction && revision !== null) {
      const binding = bindings.get(`${sourceId}:${revision}`);
      const previous = selected.get(sourceId);
      selected.set(sourceId, binding);
      const completedBy = previous !== undefined && previous !== binding ? "binding" : "recipe";
      return [{ ...event, type: "changed", completedBy, revision }];
    }
    const record = maintenanceRecord.safeParse(maintenance);
    if (action !== sourceMaintenanceAction || !record.success) return [];
    if (record.data.event === "codeRelease")
      return [{ ...event, type: "changed", completedBy: "codeRelease", revision: null }];
    if (record.data.event === "closed") return [{ ...event, type: "closed" }];
    const { kind, reason } = record.data;
    return [{ ...started, kind, reason, needsChange: true }];
  });
}

/** Read one consistent snapshot. PostgreSQL rejects any write and stops a slow statement. */
export async function readSourceMetrics(
  db: PrismaClient,
  window: { from: Date; to: Date },
  now = new Date(),
) {
  const since = new Date(now.getTime() - METRICS_RETENTION_MS);
  const { sources, claimable, runs, audits, revisions } = await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '15s'`;
      return {
        sources: await tx.festivalSource.findMany({
          select: {
            id: true,
            festivalSlug: true,
            editionId: true,
            enabled: true,
            refreshPolicy: true,
            consecutiveFailures: true,
            failureStartedAt: true,
            deprecatedAt: true,
            edition: { select: { recordState: true } },
            recipeActivation: { select: { revision: true } },
          },
        }),
        claimable: await tx.festivalSource.findMany({
          where: claimableSource,
          select: { id: true },
        }),
        runs: await readRuns(tx, since),
        audits: await readAudits(tx, since),
        revisions: await readRevisions(tx),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 },
  );
  const automated = new Set(claimable.map(({ id }) => id));
  const index = indexAudits(audits);
  const bindings = new Map(
    revisions.map(({ sourceId, revision, bindingMd5 }) => [`${sourceId}:${revision}`, bindingMd5]),
  );
  return summarizeSourceMetrics({
    now,
    ...window,
    complete: runs.length <= MAX_RUNS,
    sources: sources.map(({ refreshPolicy, edition, recipeActivation, ...source }) => ({
      ...source,
      retired: refreshPolicy === "archived" || edition?.recordState === "ARCHIVED",
      claimable: automated.has(source.id),
      revision: recipeActivation?.revision ?? null,
    })),
    runs: runs.slice(0, MAX_RUNS).map((row) => toRun(row, index)),
    revisions,
    maintenance: toMaintenance(audits, bindings),
  });
}
