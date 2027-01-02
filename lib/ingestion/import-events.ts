import { randomUUID } from "node:crypto";
import type { Database } from "../database.ts";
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

const eventPrefixes = [
  "import-event-",
  DATE_REVIEW_IMPORT_EVENT_PREFIX,
  PROGRAM_CANDIDATE_EVENT_PREFIX,
  PROGRAM_CANDIDATE_V2_EVENT_PREFIX,
  PROGRAM_DIAGNOSTIC_EVENT_PREFIX,
  PROGRAM_ADMISSION_WARNING_EVENT_PREFIX,
  PROGRAM_ROSTER_EVENT_PREFIX,
  PROGRAM_PAGE_ROSTER_EVENT_PREFIX,
];

export async function verifyDispatchEvent(database: Database, event: RecipeDispatchEvent) {
  const input = await readRecipeImportEvent(database, event.attemptId);
  if (!input) return { ready: false, obsolete: true };
  const current = await prepareRecipeImportEvent(database, input, new Date(), {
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
  database: Database,
  send: (event: RecipeDispatchEvent) => Promise<void | "obsolete">,
  limit = 10,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10)
    throw new Error("Invalid import event batch");
  const { OperationalState } = database.orm.public;
  let delivered = 0,
    failed = 0;
  const settled: Partial<Record<ImportEventReason, number>> = {};
  const deadline = Date.now() + 60_000;
  for (let n = 0; n < limit && Date.now() < deadline; n++) {
    const owner = randomUUID();
    const { sql } = database.raw;
    const claim = sql`
      UPDATE "OperationalState" SET "leaseOwner" = ${owner},
        "leaseExpiresAt" = timezone('UTC', clock_timestamp()) + interval '2 minutes'
      WHERE key = (SELECT key FROM "OperationalState"
        WHERE key LIKE ANY(string_to_array(${eventPrefixes.map((prefix) => prefix + "%").join(",")}, ','))
          AND payload->>'status' = 'pending' AND (payload->>'notBefore')::timestamptz <= clock_timestamp()
          AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= timezone('UTC', clock_timestamp()))
        ORDER BY "updatedAt" ASC LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING key, payload
    `;
    const rows = await database.query(
      claim.returnsRow({ key: "pg/text@1", payload: "pg/jsonb@1" }).build(),
    );
    if (!rows.length) break;
    const row = rows[0];
    let payload: any = row.payload;
    try {
      const prepared = await prepareRecipeImportEvent(database, payload, new Date(), {
        outboxKey: row.key,
      });
      if (prepared.defer) payload = { ...payload, notBefore: prepared.defer.toISOString() };
      else {
        let { reason } = prepared;
        if (prepared.event) {
          const receiptKey = "import-dispatch-" + prepared.event.eventId;
          const receipt = await OperationalState.where({ key: receiptKey }).first();
          if (receipt) reason = "already_sent";
          else if ((await send(prepared.event)) === "obsolete") reason = "receiver_obsolete";
          else {
            await OperationalState.createAndCount(
              [{ key: receiptKey, payload: { acceptedAt: new Date().toISOString() } }],
              { onConflict: "skip" },
            );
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
    await OperationalState.where({ key: row.key, leaseOwner: owner }).updateAll({
      payload,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
  }
  return { delivered, failed, ...(Object.keys(settled).length > 0 && { settled }) };
}
