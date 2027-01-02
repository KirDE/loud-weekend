import type { Database } from "../database.ts";
import { eventTypes, recordChange, type DetectedChange } from "../notifications.ts";

// Event, delivery fan-out and acknowledgement share one database commit.
export async function drainIngestionNotificationOutbox(
  database: Database,
  options: {
    limit?: number;
    afterRecord?: () => Promise<void>; // transaction-failure injection for E2E
  } = {},
) {
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Invalid outbox limit");
  let delivered = 0;
  for (let index = 0; index < limit; index++) {
    const processed = await database.transaction(
      async (tx) => {
        const { IngestionNotificationOutbox } = tx.orm.public;
        const row = await IngestionNotificationOutbox.where({ deliveredAt: null })
          .orderBy([(event) => event.createdAt.asc(), (event) => event.id.asc()])
          .select("id", "dedupeKey", "event")
          .forUpdate({ skipLocked: true })
          .first();
        if (!row) return false;
        const event = row.event as Partial<DetectedChange> & { occurredAt?: string };
        if (
          event.dedupeKey !== row.dedupeKey ||
          typeof event.dedupeKey !== "string" ||
          typeof event.festivalId !== "string" ||
          !eventTypes.some((type) => type === event.type) ||
          typeof event.title !== "string" ||
          typeof event.message !== "string" ||
          typeof event.occurredAt !== "string" ||
          !Number.isFinite(Date.parse(event.occurredAt))
        ) {
          throw new Error("Invalid staged notification event");
        }
        await recordChange(
          { ...event, occurredAt: new Date(event.occurredAt) } as DetectedChange,
          tx,
          { outboxId: row.id },
        );
        await options.afterRecord?.();
        await IngestionNotificationOutbox.where({ id: row.id }).updateFirst({
          deliveredAt: new Date(),
        });
        return true;
      },
      { isolationLevel: "ReadCommitted", timeout: 15_000 },
    );
    if (!processed) break;
    delivered++;
  }
  return delivered;
}
