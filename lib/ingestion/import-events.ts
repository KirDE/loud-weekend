import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { inspectSource } from "./agent-issues.ts";
import { fingerprint } from "./agent-contract.ts";
import {
  DATE_REVIEW_IMPORT_EVENT_PREFIX,
  PROGRAM_CANDIDATE_EVENT_PREFIX,
  PROGRAM_CANDIDATE_V2_EVENT_PREFIX,
  PROGRAM_ADMISSION_WARNING_EVENT_PREFIX,
  PROGRAM_DIAGNOSTIC_EVENT_PREFIX,
  PROGRAM_ROSTER_EVENT_PREFIX,
  PROGRAM_PAGE_ROSTER_EVENT_PREFIX,
  repairRetryIdentity,
  type ImportEvent,
} from "./import-event-queue.ts";
import { legacyRepairIsCurrent, legacyRepairSourceSelect } from "./parser-repairs.ts";
import {
  prepareRecipeImportEvent,
  readRecipeImportEvent,
  type RecipeDispatchEvent,
} from "./recipes/import-event.ts";
export type DispatchEvent =
  | { eventId: string; kind: "source"; sourceId: string; issueId: string }
  | { eventId: string; kind: "repair"; repairId: string }
  | RecipeDispatchEvent;

export async function prepareImportEvent(
  db: PrismaClient,
  event: ImportEvent,
  now = new Date(),
  expected: { outboxKey?: string; dispatchId?: string } = {},
): Promise<{ event?: DispatchEvent; defer?: Date }> {
  if (event.kind === "recipe") return prepareRecipeImportEvent(db, event, now, expected);
  if (event.kind === "repair") {
    const row = await db.operationalState.findUnique({
      where: { key: "parser-repair-" + event.repairId },
    });
    const p = row?.payload as any;
    if (!p || p.status === "completed") return {};
    if (typeof p.sourceId === "string") {
      const source = await db.festivalSource.findUnique({
        where: { id: p.sourceId },
        select: legacyRepairSourceSelect,
      });
      if (!legacyRepairIsCurrent(source, p.requestedAt)) return {};
    }
    const retryAt = p.retryAt ?? null;
    const eventId = fingerprint({ repairId: event.repairId, retryAt });
    const identity = retryAt
      ? repairRetryIdentity(event.repairId, p.resultHash, retryAt)
      : event.repairId;
    // An obsolete generation must not be deferred or promoted into the current retry.
    if (
      (expected.outboxKey !== undefined && expected.outboxKey !== "import-event-" + identity) ||
      (expected.dispatchId !== undefined && expected.dispatchId !== eventId)
    )
      return {};
    if (row!.leaseExpiresAt && row!.leaseExpiresAt > now) return { defer: row!.leaseExpiresAt };
    if (p.retryAt && new Date(p.retryAt) > now) return { defer: new Date(p.retryAt) };
    return {
      event: {
        kind: "repair",
        repairId: event.repairId,
        eventId,
      },
    };
  }
  const issue = await inspectSource(db, event.sourceId);
  if (!issue || !issue.attempt || issue.attempt.id !== event.attemptId) return {};
  const source = await db.festivalSource.findUniqueOrThrow({ where: { id: event.sourceId } });
  if (source.leaseExpiresAt && source.leaseExpiresAt > now) return { defer: source.leaseExpiresAt };
  const state = await db.operationalState.findUnique({ where: { key: issue.key } });
  const p = (state?.payload ?? {}) as any;
  if (p.status === "needs_user") return {};
  if (
    p.status === "resolved" &&
    !(
      issue.kind === "manual_source" &&
      p.retryAt &&
      issue.attempt.status === "REVIEW" &&
      issue.candidate?.reviewState === "PENDING" &&
      (issue.candidate.arrival || issue.candidate.overview || issue.candidate.camping)
    )
  )
    return {};
  if (state?.leaseExpiresAt && state.leaseExpiresAt > now) return { defer: state.leaseExpiresAt };
  if (p.retryAt && new Date(p.retryAt) > now) return { defer: new Date(p.retryAt) };
  if (issue.kind === "failure" && p.attempts > 0 && source.nextRunAt && source.nextRunAt > now)
    return { defer: source.nextRunAt };
  return {
    event: {
      kind: "source",
      sourceId: source.id,
      issueId: issue.issueId,
      eventId: fingerprint({
        issueId: issue.issueId,
        episode: issue.kind === "failure" ? source.lastSuccessAt : null,
        retryAt: p.retryAt ?? null,
      }),
    },
  };
}

export async function verifyDispatchEvent(db: PrismaClient, event: DispatchEvent) {
  let input: ImportEvent | null = event.kind === "repair" ? event : null;
  if (event.kind === "source") {
    const issue = await inspectSource(db, event.sourceId);
    if (issue?.attempt)
      input = { kind: "source", sourceId: event.sourceId, attemptId: issue.attempt.id };
  }
  if (event.kind === "recipe") input = await readRecipeImportEvent(db, event.attemptId);
  if (!input) return { ready: false, obsolete: true };
  const current = await prepareImportEvent(db, input, new Date(), { dispatchId: event.eventId });
  return {
    ready: Boolean(current.event && fingerprint(current.event) === fingerprint(event)),
    obsolete:
      (!current.defer && !current.event) ||
      Boolean(current.event && fingerprint(current.event) !== fingerprint(event)),
  };
}

export async function drainImportEvents(
  db: PrismaClient,
  send: (event: DispatchEvent) => Promise<void | "obsolete">,
  limit = 10,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10)
    throw new Error("Invalid import event batch");
  let delivered = 0,
    failed = 0;
  const deadline = Date.now() + 60_000;
  for (let n = 0; n < limit && Date.now() < deadline; n++) {
    const owner = randomUUID();
    const rows = await db.$queryRaw<Array<{ key: string; payload: any }>>`

      UPDATE "OperationalState" SET "leaseOwner"=
${owner}
, "leaseExpiresAt"=timezone('UTC',clock_timestamp())+interval '2 minutes'
      WHERE key=(SELECT key FROM "OperationalState"
        WHERE (key LIKE 'import-event-%' OR key LIKE ${DATE_REVIEW_IMPORT_EVENT_PREFIX + "%"}
          OR key LIKE ${PROGRAM_CANDIDATE_EVENT_PREFIX + "%"}
          OR key LIKE ${PROGRAM_CANDIDATE_V2_EVENT_PREFIX + "%"}
          OR key LIKE ${PROGRAM_DIAGNOSTIC_EVENT_PREFIX + "%"}
          OR key LIKE ${PROGRAM_ADMISSION_WARNING_EVENT_PREFIX + "%"}
          OR key LIKE ${PROGRAM_ROSTER_EVENT_PREFIX + "%"}
          OR key LIKE ${PROGRAM_PAGE_ROSTER_EVENT_PREFIX + "%"})
        AND payload->>'status'='pending' AND (payload->>'notBefore')::timestamptz<=clock_timestamp()
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt"<=timezone('UTC',clock_timestamp()))
        ORDER BY "updatedAt" ASC LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING
key,payload
`;
    if (!rows.length) break;
    const row = rows[0];
    let payload = row.payload;
    try {
      const prepared = await prepareImportEvent(db, payload, new Date(), { outboxKey: row.key });
      if (prepared.defer) payload = { ...payload, notBefore: prepared.defer.toISOString() };
      else {
        if (prepared.event) {
          const receiptKey = "import-dispatch-" + prepared.event.eventId;
          const receipt = await db.operationalState.findUnique({ where: { key: receiptKey } });
          if (!receipt && (await send(prepared.event)) !== "obsolete") {
            await db.operationalState.upsert({
              where: { key: receiptKey },
              create: { key: receiptKey, payload: { acceptedAt: new Date().toISOString() } },
              update: {},
            });
            delivered++;
          }
        }
        payload = { ...payload, status: "done" };
      }
    } catch {
      // Transport/database/receiver failure is not a reason to spend model tokens.
      failed++;
      payload = { ...payload, notBefore: new Date(Date.now() + 15 * 60_000).toISOString() };
    }
    await db.operationalState.updateMany({
      where: { key: row.key, leaseOwner: owner },
      data: {
        payload: payload as Prisma.InputJsonValue,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
  }
  return { delivered, failed };
}
