import type { DatabaseReader } from "../database.ts";
import { fingerprint } from "../ingestion/agent-contract.ts";
import { agentAsked, readOpenRequests, type RequestStep } from "./open-requests.ts";

/** Identifiers only. The agent reads the text of the visitor with the command of the request. */
export type FestivalRequestEvent = {
  kind: "festivalRequest";
  eventId: string;
  reference: string;
  step: RequestStep;
  round: number;
};

const perTick = 2;
/** Anybody can fill the form, and every message starts a model run. */
export const requestMessagesPerDay = 20;

function requestEvent(reference: string, step: RequestStep, round: number): FestivalRequestEvent {
  const event = { kind: "festivalRequest" as const, reference, step, round };
  return { ...event, eventId: fingerprint(event) };
}

/** Send the open requests to the agent. The submissions are the outbox, so a failed message stays due. */
export async function sendFestivalRequests(
  database: DatabaseReader,
  send: (event: FestivalRequestEvent) => Promise<void | "obsolete">,
  now = new Date(),
) {
  const { FestivalSubmissionAudit } = database.orm.public;
  const { sentToday } = await FestivalSubmissionAudit.where({ action: agentAsked })
    .where((entry) => entry.createdAt.gt(new Date(now.getTime() - 86_400_000)))
    .aggregate((entries) => ({ sentToday: entries.count() }));
  const limit = Math.min(perTick, requestMessagesPerDay - sentToday);
  let delivered = 0;
  if (limit <= 0) return { delivered, failed: 0 };
  for (const { id, reference, step, asked } of await readOpenRequests(database, {
    due: now,
    limit,
  })) {
    const event = requestEvent(reference, step, asked + 1);
    try {
      if ((await send(event)) === "obsolete") continue;
    } catch {
      // The next tick tries again. A second message would meet the same receiver.
      return { delivered, failed: 1 };
    }
    await FestivalSubmissionAudit.create({
      submissionId: id,
      action: agentAsked,
      detail: { step, eventId: event.eventId },
      createdAt: now,
    });
    delivered += 1;
  }
  return { delivered, failed: 0 };
}

/** Whether the request still waits for this step. The receiver asks before it starts the agent. */
export async function verifyFestivalRequest(database: DatabaseReader, event: FestivalRequestEvent) {
  const { reference, step, round } = event;
  const [request] = await readOpenRequests(database, { reference });
  const ready =
    request?.step === step && requestEvent(reference, step, round).eventId === event.eventId;
  return { ready, obsolete: !ready };
}
