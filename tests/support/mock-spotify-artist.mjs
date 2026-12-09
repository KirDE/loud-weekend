const actualFetch = globalThis.fetch;
const token = "integration-spotify-token";
const credentials = Buffer.from("integration-spotify-client:integration-spotify-secret").toString(
  "base64",
);

globalThis.fetch = async function (resource, options) {
  const url = new URL(resource instanceof Request ? resource.url : String(resource));
  const headers = new Headers(options?.headers);
  if (url.origin === "https://accounts.spotify.com") {
    if (
      url.pathname !== "/api/token" ||
      options?.method !== "POST" ||
      options.body !== "grant_type=client_credentials" ||
      headers.get("authorization") !== `Basic ${credentials}`
    )
      return Response.json({ error: "invalid request" }, { status: 400 });
    return Response.json({ access_token: token, expires_in: 3600 });
  }
  if (url.origin === "https://api.spotify.com") {
    const id = /^\/v1\/artists\/(r{21}[1-8])$/.exec(url.pathname)?.[1];
    if (!id || headers.get("authorization") !== `Bearer ${token}`)
      return Response.json({ error: "not found" }, { status: 404 });
    const number = Number(id.at(-1));
    return Response.json({
      id,
      type: number === 8 ? "track" : "artist",
      name: `Reviewed Spotify ${number}`,
    });
  }
  return actualFetch(resource, options);
};
