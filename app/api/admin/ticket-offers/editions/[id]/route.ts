import { currentAdmin } from "@/lib/admin-access";
import { adminFailure } from "@/lib/admin-responses";
import { database } from "@/lib/database";
import { readPendingTicketOffers } from "@/lib/ingestion/ticket-offer-proposal-store";

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "private, no-store" } });

/** Authenticated reviewer readback, never a public inventory endpoint. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await currentAdmin())) return reply({ error: "Forbidden" }, 403);
  try {
    const snapshot = await readPendingTicketOffers(database, (await params).id);
    return snapshot
      ? reply(snapshot)
      : reply({ error: "No tier proposal", code: "no_proposal" }, 404);
  } catch (cause) {
    return adminFailure(cause, "ticket-offers.read");
  }
}
