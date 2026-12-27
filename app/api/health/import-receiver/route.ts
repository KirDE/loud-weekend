import { db } from "@/lib/db";
import { readImportReceiver } from "@/lib/ingestion/import-receiver";

export const dynamic = "force-dynamic";

/** Whether the agent's host needs a newer receiver: docs/import-conflict-agent.md. */
export async function GET() {
  try {
    const receiver = await readImportReceiver(db);
    return Response.json(receiver, {
      status: receiver.status === "outdated" ? 503 : 200,
      headers: { "cache-control": "no-store" },
    });
  } catch {
    return Response.json({ status: "unavailable" }, { status: 503 });
  }
}
