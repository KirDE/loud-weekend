import { database } from "@/lib/database";
import { db } from "@/lib/db";
import { agentAuthorized } from "@/lib/ingestion/agent-contract";
import { verifyFestivalRequest } from "@/lib/festival-requests/dispatch";
import { festivalRequestPrompt } from "@/lib/festival-requests/instructions";
import { verifyDispatchEvent } from "@/lib/ingestion/import-events";
import { eventPrompt } from "@/lib/ingestion/import-event-instructions";
import { recordImportReceiver } from "@/lib/ingestion/import-receiver";
import { validDispatchEvent } from "@/lib/ingestion/import-event-transport.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
// Deployed agent clients may still send issue and parser-repair commands.
const retired = () =>
  reply({ error: "Retired: review stored recipe candidates through the importer recipes" }, 410);

export async function GET(request: Request) {
  if (!agentAuthorized(request)) return reply({ error: "Unauthorized" }, 401);
  const params = new URL(request.url).searchParams;
  if (params.get("mode") !== "event") return retired();
  const raw = params.get("event") ?? "";
  if (raw.length > 2048) return reply({ error: "Invalid event" }, 400);
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return reply({ error: "Invalid event" }, 400);
  }
  if (!validDispatchEvent(event) || event.kind === "probe")
    return reply({ error: "Invalid event" }, 400);
  const runbook = params.get("runbook");
  if (runbook !== null && !/^[\w:./-]{1,300}$/.test(runbook))
    return reply({ error: "Invalid runbook" }, 400);
  try {
    await recordImportReceiver(database, params.get("receiver"));
    const visitorRequest = event.kind === "festivalRequest";
    const state = await (visitorRequest
      ? verifyFestivalRequest(database, event)
      : verifyDispatchEvent(db, event));
    return reply({
      ...state,
      // An older receiver has instructions of its own and sends no runbook.
      ...(state.ready &&
        runbook && {
          instructions: visitorRequest
            ? festivalRequestPrompt(event, runbook)
            : eventPrompt(event, runbook, params.get("lineupTool") === "true"),
        }),
    });
  } catch {
    return reply({ error: "Import agent service unavailable" }, 503);
  }
}

export function POST(request: Request) {
  return agentAuthorized(request) ? retired() : reply({ error: "Unauthorized" }, 401);
}
