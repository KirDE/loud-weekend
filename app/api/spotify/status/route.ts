import { db } from "@/lib/db";
import { error, requireUser } from "@/lib/api";

import { spotifyConfig } from "@/lib/spotify";

export async function GET() {
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  try {
    spotifyConfig();
  } catch {
    return Response.json({ code: "spotify_unavailable" }, { status: 503 });
  }
  const connection = await db.spotifyConnection.findUnique({
    where: { userId: user.id },
    select: { spotifyUserId: true, lastSyncedAt: true, updatedAt: true },
  });
  return Response.json({ connected: Boolean(connection), connection });
}
