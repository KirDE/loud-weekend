import { requireAdminActor } from "@/lib/admin-auth";
import { error } from "@/lib/api";
import { database } from "@/lib/database";
import {
  metricsQuery,
  metricsWindow,
  readSourceMetrics,
} from "@/lib/ingestion/source-metrics-store";

/** Read-only export for editors and administrators: docs/source-metrics.md. */
export async function GET(request: Request) {
  const { response } = await requireAdminActor();
  if (response) return response;
  const now = new Date();
  const query = metricsQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  const window = query.success && metricsWindow(query.data, now);
  if (!window) return error("Use from and to as days (YYYY-MM-DD) within the last 400 days.", 400);
  return Response.json(await readSourceMetrics(database, window, now), {
    headers: { "Cache-Control": "no-store" },
  });
}
