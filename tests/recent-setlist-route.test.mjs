import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transform } from "esbuild";
import { NoRecentSetlistTracks, RecentSetlistRateLimit } from "../lib/catalog/recent-setlists.ts";
const require = createRequire(import.meta.url);
async function handler({ error, signedIn = true } = {}) {
  const calls = [];
  const dependencies = {
    zod: require("zod"),
    "@/lib/db": {
      db: { spotifyConnection: { findUnique: async () => ({ spotifyUserId: "synthetic" }) } },
    },
    "@/lib/api": {
      requireUser: async () => (signedIn ? { id: "synthetic" } : null),
      error: (message, status) => Response.json({ error: message }, { status }),
    },
    "@/lib/request-origin": { rejectUntrustedOrigin: () => null },
    "@/lib/spotify": { spotifyAccessToken: async () => "synthetic", spotifyEndpoints: () => ({}) },
    "@/lib/playlist-depth": { playlistDepths: ["quick", "preview", "recent", "deep"] },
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
