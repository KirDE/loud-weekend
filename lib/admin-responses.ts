import { AdminRequestError } from "@/lib/admin-request-error";
import { isWriteConflict } from "@/lib/database-errors";

const headers = { "cache-control": "private, no-store" };

export async function readAdminBody(request: Request) {
  try {
    return await request.json();
  } catch {
    throw new AdminRequestError("invalid_json", "The request body is not valid JSON");
  }
}

/** Answer a failed admin request. A refusal keeps its message; any other error only reaches the log. */
export function adminFailure(cause: unknown, operation: string) {
  const refusal = isWriteConflict(cause)
    ? new AdminRequestError(
        "concurrent_change",
        "Another change was saved at the same time. Load the current state and try again",
      )
    : cause;
  if (refusal instanceof AdminRequestError)
    return Response.json(
      { error: refusal.message, code: refusal.code },
      { status: refusal.status, headers },
    );
  logAdminFailure(cause, operation);
  return Response.json(
    { error: "The request failed", code: "internal_error" },
    { status: 500, headers },
  );
}

/** Log only the type, code and call sites: a message can quote submitted values, addresses or a URL. */
export function logAdminFailure(cause: unknown, operation: string) {
  const failure =
    cause instanceof Error ? (cause as Error & { code?: unknown; sqlState?: unknown }) : undefined;
  console.error("admin_request_failed", {
    operation,
    reason: failure?.name ?? "unknown",
    code: failure?.code ?? failure?.sqlState,
    stack: failure?.stack
      ?.split("\n")
      .filter((line) => /^\s+at /.test(line))
      .join("\n"),
  });
}
