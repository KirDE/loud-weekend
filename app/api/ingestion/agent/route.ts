import { db } from "@/lib/db";
import { agentAuthorized } from "@/lib/ingestion/agent-contract";
import { verifyDispatchEvent } from "@/lib/ingestion/import-events";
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
  try {
    return reply(await verifyDispatchEvent(db, event));
  } catch {
    return reply({ error: "Import agent service unavailable" }, 503);
  }
}

export function POST(request: Request) {
  return agentAuthorized(request) ? retired() : reply({ error: "Unauthorized" }, 401);
}
