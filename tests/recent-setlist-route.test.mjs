import * as boundedJson from "../lib/bounded-json.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transform } from "esbuild";
import { NoRecentSetlistTracks, RecentSetlistRateLimit } from "../lib/catalog/recent-setlists.ts";
import { repertoireEditionSchema } from "../lib/catalog/spotify-repertoire.ts";
import * as selectionLimits from "../lib/playlist-selection.ts";
import { editionOnHiatus } from "../lib/edition-lifecycle.ts";
import { storedRows } from "./support/stored-rows.mjs";
const require = createRequire(import.meta.url);
const edition = { festivalSlug: "synthetic", editionYear: 2027 };
const catalogue = {
  festivals: [{ slug: "synthetic", name: "Verified festival", editionYear: 2027 }],
  discoveryLineups: { artistSlugsByFestival: { synthetic: ["echo-a", "echo-b"] } },
};
class SpotifyReconnectRequired extends Error {}
class SpotifyUnavailable extends Error {}
class SelectionPlaylistRefused extends Error {}
class SelectionPlaylistNoTracks extends Error {}
async function handler({ error, signedIn = true, connected = true, tokenError } = {}) {
  const calls = [];
  const dependencies = {
    zod: require("zod"),
    "@/lib/database": {
      database: storedRows({
        SpotifyConnection: connected ? [{ spotifyUserId: "synthetic" }] : [],
      }),
    },
    "@/lib/api": {
      requireUser: async () => (signedIn ? { id: "synthetic" } : null),
      error: (message, status) => Response.json({ error: message }, { status }),
    },
    "@/lib/bounded-json": boundedJson,
    "@/lib/request-origin": { rejectUntrustedOrigin: () => null },
    "@/lib/spotify": {
      SpotifyReconnectRequired,
      SpotifyUnavailable,
      spotifyAccessToken: async () => {
        if (tokenError) throw tokenError;
        return "synthetic";
      },
      spotifyDeadline: () => AbortSignal.abort(),
      spotifyEndpoints: () => ({ api: "https://api.example.test" }),
    },
    "@/lib/playlist-depth": { playlistDepths: ["quick", "preview", "recent", "deep"] },
    "@/lib/catalog/repository": { getCatalog: async () => catalogue },
    "@/lib/catalog/spotify-repertoire": { repertoireEditionSchema },
    "@/lib/edition-lifecycle": { editionOnHiatus },
    "@/lib/playlist-selection": selectionLimits,
    "@/lib/catalog/selection-artists": {
      selectionArtists: async () => [{ name: "Bound canonical" }],
    },
    "@/lib/catalog/recent-setlists": {
      NoRecentSetlistTracks,
      RecentSetlistRateLimit,
      withRecentSetlists: async (_db, artists) => {
        calls.push("evidence");
        return artists;
      },
    },
    "@/lib/selection-playlist": {
      SelectionPlaylistRateLimit: class extends Error {},
      SelectionPlaylistRefused,
      SelectionPlaylistNoTracks,
      SelectionPlaylistWriteUnconfirmed: class extends Error {},
      createSelectionPlaylist: async (input) => {
        calls.push(input);
        if (error) throw error;
        return {
          trackCount: 2,
          unresolved: [],
          playlistUrl: "https://open.spotify.com/playlist/synthetic",
        };
      },
    },
  };
  const source = await readFile(
    new URL("../app/api/spotify/selection-playlist/route.ts", import.meta.url),
    "utf8",
  );
  const { code } = await transform(source, { loader: "ts", format: "cjs" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (key) => {
      if (!Object.hasOwn(dependencies, key)) throw Error("Unexpected boundary: " + key);
      return dependencies[key];
    },
    module,
    module.exports,
  );
  return { POST: module.exports.POST, calls };
}
const request = (depth = "recent") =>
  new Request("https://synthetic.test/api/spotify/selection-playlist", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      artists: ["Alias"],
      festivals: ["Synthetic"],
      depth,
      recentEvidence: { forged: true },
    }),
  });
test("actual authenticated route accepts fourth mode and uses server-resolved evidence, not caller cache", async () => {
  const h = await handler();
  const response = await h.POST(request());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).trackCount, 2);
  assert.equal(h.calls[0], "evidence");
  assert.equal(h.calls[1].depth, "recent");
  assert.equal(h.calls[1].recentEvidence, undefined);
  assert.deepEqual(h.calls[1].canonicalArtists, [{ name: "Bound canonical" }]);
});
test(
  "missing evidence/quota retain fallback statuses; " +
    "unsigned or unknown-mode requests do not collect",
  async () => {
    for (const [error, status, code] of [
      [new NoRecentSetlistTracks(), 409, "recent_unavailable"],
      [new RecentSetlistRateLimit(), 429, "setlist_rate_limited"],
    ]) {
      const h = await handler({ error });
      const response = await h.POST(request());
      assert.equal(response.status, status);
      assert.equal((await response.json()).code, code);
    }
    const denied = await handler({ signedIn: false });
    assert.equal((await denied.POST(request())).status, 401);
    assert.equal(denied.calls.length, 0);
    const invalid = await handler();
    assert.equal((await invalid.POST(request("unverified"))).status, 400);
    assert.equal(invalid.calls.length, 0);
    const ordinary = await handler();
    await ordinary.POST(request("preview"));
    assert.equal(ordinary.calls.length, 1);
  },
);

const submit = (payload) =>
  new Request("https://synthetic.test/api/spotify/selection-playlist", {
    method: "POST",
    body: JSON.stringify(payload),
  });

test("canonical requests preserve separate identities and trust catalog festival labels only", async () => {
  const h = await handler();
  const response = await h.POST(
    submit({ artistSlugs: ["echo-b", "echo-a", "echo-a"], editions: [edition, edition] }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(h.calls[0].artists, ["echo-b", "echo-a"]);
  assert.deepEqual(h.calls[0].festivals, ["Verified festival"]);
});

test("canonical requests reject stale editions, off-roster slugs and oversized/mixed payloads", async () => {
  for (const payload of [
    { artistSlugs: ["echo-a"], editions: [{ ...edition, editionYear: 2026 }] },
    { artistSlugs: ["off-roster"], editions: [edition] },
    { artistSlugs: ["echo-a"], editions: Array(51).fill(edition) },
    { artistSlugs: Array(251).fill("echo-a"), editions: [edition] },
    { artistSlugs: ["echo-a"], editions: [edition], artists: ["Echo"], festivals: ["Synthetic"] },
  ]) {
    const h = await handler();
    assert.equal((await h.POST(submit(payload))).status, 400);
    assert.deepEqual(h.calls, []);
  }
});

test("Spotify prerequisite failures have distinct codes and do not start a provider write", async () => {
  for (const [fixture, status, code] of [
    [{ connected: false }, 409, "spotify_connection_required"],
    [{ tokenError: new SpotifyReconnectRequired() }, 409, "spotify_connection_required"],
    [{ tokenError: new SpotifyUnavailable() }, 503, "spotify_unavailable"],
  ]) {
    const h = await handler(fixture);
    const response = await h.POST(request("quick"));
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
    assert.deepEqual(h.calls, []);
  }
});

test("definite failures have their own codes and every Spotify request has a time limit", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const [error, status, code] of [
    [new SelectionPlaylistRefused(), 502, "creation_refused"],
    [new SelectionPlaylistNoTracks(), 409, "no_suitable_tracks"],
  ]) {
    const response = await (await handler({ error })).POST(request("quick"));
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
  }

  const h = await handler();
  await h.POST(request("quick"));
  const fetched = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  await h.calls[0].request("https://api.spotify.com/v1/me/playlists", { method: "POST" });
  const [url, init] = fetched.mock.calls[0].arguments;
  assert.equal(url, "https://api.example.test/v1/me/playlists");
  assert.equal(init.method, "POST");
  assert.equal(init.signal.aborted, true);
});
