import { alertBatch, maxBatchBytes, saveAlertBatch, turnOffScopedAlerts } from "@/lib/alert-batch";
import { error, requireUser } from "@/lib/api";
import { readBoundedJson } from "@/lib/bounded-json";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { batchSize } from "@/lib/saved-alerts";

export async function PUT(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const body = await readBoundedJson(request, maxBatchBytes);
  if (body.tooLarge) return error("The notification batch is too large. Nothing was saved.", 413);
  const parsed = alertBatch.safeParse(body.value);
  if (!parsed.success) return error("Invalid notification batch.");
  if (parsed.data.channel === "EMAIL" && !user.emailVerified)
    return error("Verify your account email before enabling email notifications.", 409);
  if (!(await saveAlertBatch(user.id, parsed.data)))
    return error("Unknown festival or unverified artist. Nothing was saved.");
  return Response.json({ saved: batchSize(parsed.data) });
}

/** Keeps the entries, so that each one can be enabled again. */
export async function DELETE(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  return Response.json({ turnedOff: await turnOffScopedAlerts(user.id) });
}
