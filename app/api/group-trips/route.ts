import { z } from "zod";
import { requireUser } from "@/lib/api";
import { readBoundedJson } from "@/lib/bounded-json";
import { database } from "@/lib/database";
import {
  acceptGroupTripInvite,
  addGroupTripComment,
  createGroupTrip,
  deleteGroupTrip,
  GroupTripError,
  inviteToGroupTrip,
  leaveGroupTrip,
  listGroupTrips,
  readGroupTrip,
  removeGroupTripComment,
  revokeGroupTripInvite,
  setGroupTripVote,
} from "@/lib/group-trips";
import { requestHasTrustedOrigin } from "@/lib/request-origin";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const action = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("create"),
    title: z.string().trim().min(1).max(80),
    editionIds: z.array(id).min(1).max(12),
  }),
  z.strictObject({
    kind: z.literal("accept"),
    secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    memberName: z.string().trim().min(1).max(40),
  }),
  z.strictObject({ kind: z.literal("invite"), tripId: id, role: z.enum(["VIEWER", "VOTER"]) }),
  z.strictObject({
    kind: z.literal("revoke"),
    tripId: id,
    inviteId: id,
    confirmed: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("vote"),
    tripId: id,
    editionId: id,
    choice: z.enum(["GOING", "MAYBE", "NOT_GOING"]).nullable(),
  }),
  z.strictObject({
    kind: z.literal("comment"),
    tripId: id,
    editionId: id,
    body: z.string().trim().min(1).max(500),
  }),
  z.strictObject({ kind: z.literal("remove-comment"), tripId: id, commentId: id }),
  z.strictObject({ kind: z.literal("leave"), tripId: id }),
  z.strictObject({ kind: z.literal("delete"), tripId: id }),
]);

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
}

function failure(error: unknown) {
  if (!(error instanceof GroupTripError)) return json({ error: "unavailable" }, 500);
  return json(
    { error: error.code },
    { missing: 404, invalid: 400, limit: 409, name: 409, unconfirmed: 409 }[error.code],
  );
}

// Request bodies are small and can include a single-use secret. Never log them.
async function readAction(request: Request) {
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
  )
    return;
  return action.safeParse((await readBoundedJson(request, 4096)).value).data;
}

export async function GET(request: Request) {
  const user = await requireUser();
  if (!user) return json({ error: "auth" }, 401);
  const tripId = new URL(request.url).searchParams.get("trip");
  if (tripId !== null && !id.safeParse(tripId).success) return json({ error: "invalid" }, 400);
  try {
    return json(
      tripId === null
        ? await listGroupTrips(database, user.id)
        : await readGroupTrip(database, user.id, tripId),
    );
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  if (!requestHasTrustedOrigin(request)) return json({ error: "origin" }, 403);
  const user = await requireUser();
  if (!user) return json({ error: "auth" }, 401);
  const input = await readAction(request);
  if (!input) return json({ error: "invalid" }, 400);
  try {
    switch (input.kind) {
      case "create":
        return json(await createGroupTrip(database, user.id, input.title, input.editionIds), 201);
      case "accept":
        return json(await acceptGroupTripInvite(database, user.id, input.secret, input.memberName));
      case "invite":
        return json(await inviteToGroupTrip(database, user.id, input.tripId, input.role), 201);
      case "revoke":
        await revokeGroupTripInvite(
          database,
          user.id,
          input.tripId,
          input.inviteId,
          input.confirmed,
        );
        break;
      case "vote":
        await setGroupTripVote(database, user.id, input.tripId, input.editionId, input.choice);
        break;
      case "comment":
        await addGroupTripComment(database, user.id, input.tripId, input.editionId, input.body);
        break;
      case "remove-comment":
        await removeGroupTripComment(database, user.id, input.tripId, input.commentId);
        break;
      case "leave":
        await leaveGroupTrip(database, user.id, input.tripId);
        break;
      case "delete":
        await deleteGroupTrip(database, user.id, input.tripId);
        break;
    }
    return json({ ok: true });
  } catch (error) {
    return failure(error);
  }
}
