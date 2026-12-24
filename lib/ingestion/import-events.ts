import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { fingerprint } from "./agent-contract.ts";
import {
  DATE_REVIEW_IMPORT_EVENT_PREFIX,
  PROGRAM_CANDIDATE_EVENT_PREFIX,
  PROGRAM_CANDIDATE_V2_EVENT_PREFIX,
  PROGRAM_ADMISSION_WARNING_EVENT_PREFIX,
  PROGRAM_DIAGNOSTIC_EVENT_PREFIX,
  PROGRAM_ROSTER_EVENT_PREFIX,
  PROGRAM_PAGE_ROSTER_EVENT_PREFIX,
  type ImportEventReason,
} from "./import-event-queue.ts";
import {
  prepareRecipeImportEvent,
  readRecipeImportEvent,
  type RecipeDispatchEvent,
} from "./recipes/import-event.ts";

export async function verifyDispatchEvent(db: PrismaClient, event: RecipeDispatchEvent) {
  const input = await readRecipeImportEvent(db, event.attemptId);
  if (!input) return { ready: false, obsolete: true };
  const current = await prepareRecipeImportEvent(db, input, new Date(), {
    dispatchId: event.eventId,
  });
  return {
    ready: Boolean(current.event && fingerprint(current.event) === fingerprint(event)),
    obsolete:
      (!current.defer && !current.event) ||
      Boolean(current.event && fingerprint(current.event) !== fingerprint(event)),
  };
}

export async function drainImportEvents(
  db: PrismaClient,
  send: (event: RecipeDispatchEvent) => Promise<void | "obsolete">,
  limit = 10,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10)
    throw new Error("Invalid import event batch");
  let delivered = 0,
    failed = 0;
  const settled: Partial<Record<ImportEventReason, number>> = {};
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
      const prepared = await prepareRecipeImportEvent(db, payload, new Date(), {
        outboxKey: row.key,
      });
      if (prepared.defer) payload = { ...payload, notBefore: prepared.defer.toISOString() };
      else {
        let { reason } = prepared;
        if (prepared.event) {
          const receiptKey = "import-dispatch-" + prepared.event.eventId;
          const receipt = await db.operationalState.findUnique({ where: { key: receiptKey } });
          if (receipt) reason = "already_sent";
          else if ((await send(prepared.event)) === "obsolete") reason = "receiver_obsolete";
          else {
            await db.operationalState.upsert({
              where: { key: receiptKey },
              create: { key: receiptKey, payload: { acceptedAt: new Date().toISOString() } },
              update: {},
            });
            delivered++;
          }
        }
        payload = { ...payload, status: "done", ...(reason && { reason }) };
        if (reason) settled[reason] = (settled[reason] ?? 0) + 1;
      }
    } catch {
      // Transport/database/receiver failure is not a reason to spend model tokens.
      // An event that this release cannot read waits here for a release that can.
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
  return { delivered, failed, ...(Object.keys(settled).length > 0 && { settled }) };
}
