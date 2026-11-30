import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { requireUser, error } from "@/lib/api";
import { spotifyConfig, spotifyEndpoints } from "@/lib/spotify";

import { spotifyPlannerLanguage, spotifyPlannerReturn } from "@/lib/spotify-planner-return";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const language = spotifyPlannerLanguage(url.searchParams.get("planner"));
  const base = process.env.APP_URL || url.origin;
  if (!(await requireUser())) {
    if (language) return spotifyPlannerReturn(language, "signin", base);
    return error("Authentication required.", 401);
  }
  try {
    const config = spotifyConfig();
    const state = randomBytes(24).toString("base64url");
    const jar = await cookies();
    const options = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax" as const,
      path: "/",
      maxAge: 600,
    };
    jar.set("spotify_oauth_state", state, options);
    if (language) jar.set("spotify_planner_language", language, options);
    else jar.delete("spotify_planner_language");
    const url = new URL(`${spotifyEndpoints().accounts}/authorize`);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: config.redirectUri,
      state,
      scope:
        "playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public",
    }).toString();
    return Response.redirect(url);
  } catch {
    if (language) return spotifyPlannerReturn(language, "unavailable", base);
    return error("Spotify OAuth is not configured.", 503);
  }
}
