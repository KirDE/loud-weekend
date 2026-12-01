import { accountDeletionEnabled, deleteOwnAccount } from "@/lib/account-deletion";
import { currentSession, SESSION_COOKIE } from "@/lib/auth";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { cookies } from "next/headers";

const headers = { "Cache-Control": "private, no-store" };

export async function DELETE(request: Request) {
  const denied = rejectUntrustedOrigin(request);
  if (denied) {
    denied.headers.set("Cache-Control", headers["Cache-Control"]);
    return denied;
  }

  const session = await currentSession();
  if (!session) return Response.json({ code: "SIGN_IN" }, { status: 401, headers });
  if (!accountDeletionEnabled()) {
    return Response.json({ code: "UNAVAILABLE" }, { status: 503, headers });
  }
  if (request.headers.get("x-confirm-account-deletion") !== "true") {
    return Response.json({ code: "CONFIRMATION_REQUIRED" }, { status: 400, headers });
  }

  const result = await deleteOwnAccount(session);
  if (result !== "DELETED") {
    return Response.json({ code: result }, { status: 409, headers });
  }
  (await cookies()).delete(SESSION_COOKIE);
  return new Response(null, { status: 204, headers });
}
