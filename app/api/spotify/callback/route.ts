import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { encrypt } from "@/lib/secrets";
import { spotifyConfig, spotifyEndpoints } from "@/lib/spotify";
import { error } from "@/lib/api";

import { spotifyPlannerLanguage, spotifyPlannerReturn } from "@/lib/spotify-planner-return";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const jar = await cookies();
  const expectedState = jar.get("spotify_oauth_state")?.value;
  const language = spotifyPlannerLanguage(jar.get("spotify_planner_language")?.value);
  const base = process.env.APP_URL || url.origin;
  jar.delete("spotify_oauth_state");
  jar.delete("spotify_planner_language");
  const user = await currentUser();
  if (!user) {
    if (language) return spotifyPlannerReturn(language, "signin", base);
    return error("Authentication required.", 401);
  }
  if (
    !expectedState ||
    url.searchParams.get("state") !== expectedState ||
    !url.searchParams.get("code")
  ) {
    if (language) return spotifyPlannerReturn(language, "failed", base);
    return error("Invalid Spotify OAuth response.", 400);
  }
  const config = spotifyConfig();
  const endpoints = spotifyEndpoints();
  const tokenResponse = await fetch(`${endpoints.accounts}/api/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: url.searchParams.get("code")!,
      redirect_uri: config.redirectUri,
    }),
    cache: "no-store",
  });
  if (!tokenResponse.ok) {
    if (language) return spotifyPlannerReturn(language, "failed", base);
    return error("Spotify authorization failed.", 502);
  }
  const tokens = (await tokenResponse.json()) as { access_token: string; refresh_token: string };
  const profileResponse = await fetch(`${endpoints.api}/v1/me`, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
    cache: "no-store",
  });
  if (!profileResponse.ok) {
    if (language) return spotifyPlannerReturn(language, "failed", base);
    return error("Spotify profile lookup failed.", 502);
  }
  const profile = (await profileResponse.json()) as { id: string };
  await db.spotifyConnection.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      spotifyUserId: profile.id,
      encryptedRefreshToken: encrypt(tokens.refresh_token),
    },
    update: { spotifyUserId: profile.id, encryptedRefreshToken: encrypt(tokens.refresh_token) },
  });
  if (language) return spotifyPlannerReturn(language, "connected", base);
  return Response.redirect(new URL("/?spotify=connected", base));
}
