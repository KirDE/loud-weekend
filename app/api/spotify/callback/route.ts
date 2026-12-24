import { cookies } from "next/headers";
import { z } from "zod";
import { db } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { encrypt } from "@/lib/secrets";
import { spotifyConfig, spotifyDeadline, spotifyEndpoints } from "@/lib/spotify";
import { error } from "@/lib/api";

import { spotifyPlannerLanguage, spotifyPlannerReturn } from "@/lib/spotify-planner-return";

const tokenReply = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
});
const profileReply = z.object({ id: z.string().min(1) });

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
  const failed = (message: string) =>
    language ? spotifyPlannerReturn(language, "failed", base) : error(message, 502);
  try {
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
      signal: spotifyDeadline(),
    });
    if (!tokenResponse.ok) return failed("Spotify authorization failed.");
    const tokens = tokenReply.parse(await tokenResponse.json());
    const profileResponse = await fetch(`${endpoints.api}/v1/me`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      cache: "no-store",
      signal: spotifyDeadline(),
    });
    if (!profileResponse.ok) return failed("Spotify profile lookup failed.");
    const profile = profileReply.parse(await profileResponse.json());
    await db.spotifyConnection.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        spotifyUserId: profile.id,
        encryptedRefreshToken: encrypt(tokens.refresh_token),
      },
      update: { spotifyUserId: profile.id, encryptedRefreshToken: encrypt(tokens.refresh_token) },
    });
  } catch (cause) {
    // Only the error type: a parser message can quote a part of the token reply.
    console.error("spotify_callback_failed", {
      userId: user.id,
      reason: cause instanceof Error ? cause.name : "unknown",
    });
    return failed("Spotify authorization failed.");
  }
  if (language) return spotifyPlannerReturn(language, "connected", base);
  return Response.redirect(new URL("/?spotify=connected", base));
}
