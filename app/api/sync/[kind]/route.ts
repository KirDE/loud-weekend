import { z } from "zod";
import { database } from "@/lib/database";
import { isDuplicate } from "@/lib/database-errors";
import { error, requireUser } from "@/lib/api";
import { readBoundedJson } from "@/lib/bounded-json";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { tripBudgetsSchema } from "@/lib/trip-budget";
import { collectionsForSelection } from "@/lib/collections";
import { verifiedSeasonAttendance } from "@/lib/catalog/season-attendance";

const kinds = {
  favorites: "FAVORITES",
  collections: "COLLECTIONS",
  "saved-filters": "SAVED_FILTERS",
  plans: "FESTIVAL_PLANS",
  "season-attendance": "SEASON_ATTENDANCE",
  budgets: "TRIP_BUDGETS",
} as const;
const syncKind = (name: string) =>
  Object.hasOwn(kinds, name) ? kinds[name as keyof typeof kinds] : undefined;
const input = z.object({
  payload: z.json().refine((value) => value !== null),
  revision: z.number().int().nonnegative(),
  accountId: z.string().min(1).max(100).optional(),
});
// Leaves room for a large realistic document: 500 imported playlists and 5,000 excluded artists.
const maxBodyBytes = 512 * 1024;
const privateHeaders = { "Cache-Control": "private, no-store" };

export async function GET(request: Request, context: { params: Promise<{ kind: string }> }) {
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const kind = syncKind((await context.params).kind);
  if (!kind) return error("Unknown sync document.", 404);
  const accountId = request.headers.get("X-Sync-Account");
  if (accountId !== null && accountId !== user.id)
    return error("The signed-in account changed.", 409);
  const document = await database.orm.public.SyncDocument.where({ userId: user.id, kind }).first();
  return Response.json({ document }, { headers: privateHeaders });
}

export async function PUT(request: Request, context: { params: Promise<{ kind: string }> }) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const kind = syncKind((await context.params).kind);
  if (!kind) return error("Unknown sync document.", 404);
  const body = await readBoundedJson(request, maxBodyBytes);
  if (body.tooLarge) return error("Sync document is too large. Nothing was overwritten.", 413);
  const parsed = input.safeParse(body.value);
  if (!parsed.success) return error("Payload and revision are required.");
  if (
    (kind === "SEASON_ATTENDANCE" || parsed.data.accountId !== undefined) &&
    parsed.data.accountId !== user.id
  ) {
    return error("The signed-in account changed. Load the latest document.", 409);
  }
  const documents = database.orm.public.SyncDocument.where({ userId: user.id, kind });
  const existing = await documents.first();
  if ((existing?.revision ?? 0) !== parsed.data.revision)
    return error("Sync conflict. Fetch the latest document.", 409);
  let payload: z.infer<typeof input>["payload"];
  if (kind === "TRIP_BUDGETS" && !tripBudgetsSchema.safeParse(parsed.data.payload).success) {
    return error("Invalid trip budgets. Nothing was overwritten.", 400);
  }
  try {
    payload = (
      kind === "COLLECTIONS"
        ? collectionsForSelection(existing?.payload, parsed.data.payload)
        : parsed.data.payload
    ) as typeof payload;
  } catch {
    return error("Unsupported collections document. Nothing was overwritten.", 400);
  }
  if (kind === "SEASON_ATTENDANCE") {
    const verified = await verifiedSeasonAttendance(database, payload, existing?.payload);
    if (!verified) return error("Attendance must refer to public festival editions.", 400);
    payload = verified;
  }
  try {
    const [document] = existing
      ? await documents
          .where({ id: existing.id, revision: existing.revision })
          .updateAll({ payload, revision: existing.revision + 1 })
      : [await documents.create({ userId: user.id, kind, payload })];
    if (!document) return error("Sync conflict. Fetch the latest document.", 409);
    return Response.json({ document }, { status: existing ? 200 : 201, headers: privateHeaders });
  } catch (cause) {
    if (isDuplicate(cause)) return error("Sync conflict. Fetch the latest document.", 409);
    throw cause;
  }
}
