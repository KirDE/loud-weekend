import { database } from "@/lib/database";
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
  const connection = await database.orm.public.SpotifyConnection.where({ userId: user.id })
    .select("spotifyUserId", "lastSyncedAt", "updatedAt")
    .first();
  return Response.json({ connected: Boolean(connection), connection });
}
