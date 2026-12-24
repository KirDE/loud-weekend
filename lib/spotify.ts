import { decrypt } from "@/lib/secrets";

export const spotifyEndpoints = () => ({
  accounts: (process.env.SPOTIFY_ACCOUNTS_URL ?? "https://accounts.spotify.com").replace(/\/$/, ""),
  api: (process.env.SPOTIFY_API_URL ?? "https://api.spotify.com").replace(/\/$/, ""),
});

/** A visitor waits for these requests, so a silent provider must end in the caller's failure path. */
export const spotifyDeadline = () => AbortSignal.timeout(10_000);

export class SpotifyUnavailable extends Error {}
export class SpotifyReconnectRequired extends Error {}

export const spotifyConfig = () => {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  const appUrl = process.env.APP_URL;
  if (!clientId || !clientSecret || !appUrl)
    throw new SpotifyUnavailable("Spotify OAuth is not configured");
  return {
    clientId,
    clientSecret,
    redirectUri: `${appUrl.replace(/\/$/, "")}/api/spotify/callback`,
  };
};

export async function spotifyAccessToken(encryptedRefreshToken: string) {
  const config = spotifyConfig();
  const response = await fetch(`${spotifyEndpoints().accounts}/api/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: decrypt(encryptedRefreshToken),
    }),
    cache: "no-store",
    signal: spotifyDeadline(),
  });
  if (!response.ok) {
    const body = response.status === 400 ? await response.json().catch(() => null) : null;
    if (body?.error === "invalid_grant") throw new SpotifyReconnectRequired();
    throw new Error("Spotify token refresh failed");
  }
  return ((await response.json()) as { access_token: string }).access_token;
}
