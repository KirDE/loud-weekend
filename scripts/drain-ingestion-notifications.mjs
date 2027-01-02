import { drainImportEvents } from "../lib/ingestion/import-events.ts";
import { sendFestivalRequests } from "../lib/festival-requests/dispatch.ts";
import { sendRequestReplies } from "../lib/festival-requests/replies.ts";
import { sendImportEvent, transportConfigured } from "../lib/ingestion/import-event-transport.mjs";
import { database } from "../lib/database.ts";
import { db } from "../lib/db.ts";
import { drainIngestionNotificationOutbox } from "../lib/ingestion/notification-outbox.ts";

// Fixed bounded drain, used independently and by the opt-in tick.
if (process.argv.length !== 3 || process.argv[2] !== "--db-due" || !process.env.DATABASE_URL) {
  throw new Error("Requires DATABASE_URL and explicit --db-due (fixed batch cap 100)");
}
try {
  // Existing importer tick drains its own durable events, including after an idle/failed fetch.
  // No OpenClaw-side timer, model health probe or queue observer is involved.
  const events = transportConfigured()
    ? await drainImportEvents(database, sendImportEvent)
    : { delivered: 0, failed: 0 };
  const delivered = await drainIngestionNotificationOutbox(database, { limit: 100 });
  // The requests of the form come last and only in the time that is left, so they hold up nothing else.
  // The tick stops this process after 120 seconds, and two messages to the agent take up to 50.
  const festivalRequests =
    transportConfigured() && performance.now() < 60_000
      ? await sendFestivalRequests(database, sendImportEvent)
      : { delivered: 0, failed: 0 };
  const repliesMs = 80_000 - performance.now();
  const requestReplies = await sendRequestReplies(database, undefined, undefined, repliesMs);
  console.log(
    JSON.stringify({ delivered, importEvents: events, festivalRequests, requestReplies }),
  );
} finally {
  await db.$disconnect();
}
