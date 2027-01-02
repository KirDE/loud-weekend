import * as boundedJson from "../lib/bounded-json.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { transform } from "esbuild";
import * as collections from "../lib/collections.ts";
import * as secrets from "../lib/secrets.ts";
import * as plannerReturn from "../lib/spotify-planner-return.ts";
import * as spotify from "../lib/spotify.ts";

const require = createRequire(import.meta.url);
Object.assign(process.env, {
  APP_URL: "https://app.example.test",
  AUTH_SECRET: "synthetic-secret-with-at-least-32-characters",
  SPOTIFY_ACCOUNTS_URL: "https://accounts.example.test",
  SPOTIFY_API_URL: "https://api.example.test",
  SPOTIFY_CLIENT_ID: "synthetic-client",
  SPOTIFY_CLIENT_SECRET: "synthetic-client-secret",
});
const user = { id: "synthetic-user" };
const tokens = { access_token: "synthetic-access", refresh_token: "synthetic-refresh" };

async function route(name, boundaries) {
  const dependencies = {
    zod: require("zod"),
    "@/lib/api": {
      requireUser: async () => user,
      error: (message, status) => Response.json({ error: message }, { status }),
    },
    "@/lib/spotify": spotify,
    ...boundaries,
  };
  const source = await readFile(
    new URL(`../app/api/spotify/${name}/route.ts`, import.meta.url),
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
  return module.exports;
}

const reset = () => {
  throw new TypeError("fetch failed");
};
/** A reply that arrives after any deadline: only a request without a deadline still receives it. */
const late = (reply) => (init) => {
  init.signal?.throwIfAborted();
  return reply;
};
function provider(t, replies) {
  t.mock.method(AbortSignal, "timeout", () =>
    AbortSignal.abort(new DOMException("Synthetic deadline", "TimeoutError")),
  );
  t.mock.method(globalThis, "fetch", async (input, init) => {
    let reply = replies[new URL(input).pathname];
    if (typeof reply === "function") reply = reply(init);
    return reply instanceof Response ? reply : Response.json(reply);
  });
}

async function finishConnection(t, replies, planner) {
  provider(t, { "/api/token": tokens, "/v1/me": { id: "synthetic-provider-user" }, ...replies });
  const logged = t.mock.method(console, "error", () => {});
  const saved = [];
  const jar = new Map([["spotify_oauth_state", { value: "state" }]]);
  if (planner) jar.set("spotify_planner", { value: planner });
  const { GET } = await route("callback", {
    "next/headers": { cookies: async () => jar },
    "@/lib/auth": { currentUser: async () => user },
    "@/lib/db": { db: { spotifyConnection: { upsert: async (value) => saved.push(value) } } },
    "@/lib/secrets": secrets,
    "@/lib/spotify-planner-return": plannerReturn,
  });
  const response = await GET(
    new Request("https://app.example.test/api/spotify/callback/?code=synthetic-code&state=state"),
  );
  return { response, saved, logged: JSON.stringify(logged.mock.calls.map((c) => c.arguments)) };
}

test("a complete Spotify reply stores the connection and returns to the planner", async (t) => {
  const { response, saved } = await finishConnection(t, {}, "1");
  assert.equal(
    response.headers.get("location"),
    "https://app.example.test/planner/?spotify=connected",
  );
  assert.equal(saved[0].create.spotifyUserId, "synthetic-provider-user");
  assert.equal(secrets.decrypt(saved[0].create.encryptedRefreshToken), tokens.refresh_token);
});

test("a connection that began on the playlist page returns there", async (t) => {
  for (const [replies, outcome] of [
    [{}, "connected"],
    [{ "/v1/me": reset }, "failed"],
  ]) {
    const { response } = await finishConnection(t, replies, "playlist");
    assert.equal(
      response.headers.get("location"),
      `https://app.example.test/planner/playlist/?spotify=${outcome}`,
    );
    t.mock.restoreAll();
  }
});

for (const [name, replies] of [
  ["a connection reset at the token request", { "/api/token": reset }],
  ["a connection reset at the profile request", { "/v1/me": reset }],
  ["a token reply after the deadline", { "/api/token": late(tokens) }],
  ["a profile reply after the deadline", { "/v1/me": late({ id: "synthetic-late" }) }],
  ["a token reply without refresh_token", { "/api/token": { access_token: "synthetic-access" } }],
  ["a profile reply without id", { "/v1/me": {} }],
])
  test(`${name} returns to the planner's recovery message`, async (t) => {
    const planner = await finishConnection(t, replies, "1");
    assert.equal(planner.response.status, 302);
    assert.equal(
      planner.response.headers.get("location"),
      "https://app.example.test/planner/?spotify=failed",
    );
    assert.deepEqual(planner.saved, []);
    assert.match(planner.logged, /spotify_callback_failed/);
    assert.doesNotMatch(planner.logged, /synthetic-(access|refresh|code|client)/);
    t.mock.restoreAll();
    const { response } = await finishConnection(t, replies);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "Spotify authorization failed." });
  });

const playlist = (id, fields) => ({
  id,
  name: "Playlist " + id,
  external_urls: { spotify: "https://open.spotify.com/playlist/" + id },
  images: [],
  owner: { id: "owner", display_name: null },
  ...fields,
});

const page = (items) => ({ items, next: null });

async function importPlaylists(t, replies, connected = true) {
  provider(t, { "/api/token": tokens, ...replies });
  let payload;
  const tx = {
    syncDocument: {
      create: async ({ data }) => {
        payload = data.payload;
        return { id: "synthetic-document" };
      },
      findUniqueOrThrow: async () => ({ payload }),
    },
    spotifyConnection: { updateMany: async () => ({ count: 1 }) },
  };
  const { POST } = await route("sync", {
    "@prisma/client": {
      Prisma: { PrismaClientKnownRequestError: class extends Error {} },
      SyncKind: { COLLECTIONS: "COLLECTIONS" },
    },
    "@/lib/collections": collections,
    "@/lib/db": {
      db: {
        spotifyConnection: {
          findUnique: async () =>
            connected ? { encryptedRefreshToken: secrets.encrypt("synthetic-refresh") } : null,
        },
        syncDocument: { findUnique: async () => null },
        $transaction: (work) => work(tx),
      },
    },
    "@/lib/bounded-json": boundedJson,
    "@/lib/request-origin": { rejectUntrustedOrigin: () => null },
  });
  const response = await POST(
    new Request("https://app.example.test/api/spotify/sync", {
      method: "POST",
      headers: { "X-Sync-Account": user.id },
      body: JSON.stringify({ revision: 0 }),
    }),
  );
  return { response, payload };
}

test("import accepts current and legacy count fields, null images and unreported counts", async (t) => {
  const { response, payload } = await importPlaylists(t, {
    "/v1/me/playlists": page([
      playlist("legacy", { tracks: { total: 3 }, images: [{ url: "https://images.test/a" }] }),
      playlist("current", { items: { total: 4 } }),
      playlist("both", { items: { total: 5 }, tracks: { total: 5 } }),
      playlist("empty", { items: { total: 0 }, images: null }),
      playlist("followed"),
    ]),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    payload.spotify.playlists.map(({ id, image, trackCount }) => [id, image, trackCount]),
    [
      ["legacy", "https://images.test/a", 3],
      ["current", null, 4],
      ["both", null, 5],
      ["empty", null, 0],
      ["followed", null, null],
    ],
  );
  // The panel and every later synchronization must be able to read the stored document again.
  assert.deepEqual(collections.readCollections(payload), payload);
});

for (const [name, replies] of [
  ["a malformed count", { "/v1/me/playlists": page([playlist("one", { items: { total: "3" } })]) }],
  [
    "a refreshed token after the deadline",
    { "/api/token": late(tokens), "/v1/me/playlists": page([]) },
  ],
  ["a playlist reply after the deadline", { "/v1/me/playlists": late(page([])) }],
])
  test(`${name} stores nothing and reports the failed import`, async (t) => {
    const { response, payload } = await importPlaylists(t, replies);
    assert.equal(response.status, 502);
    assert.equal(payload, undefined);
  });

for (const [name, replies, connected, expected] of [
  ["a missing connection", {}, false, [409, "spotify_connection_required"]],
  [
    "a withdrawn permission",
    { "/api/token": Response.json({ error: "invalid_grant" }, { status: 400 }) },
    true,
    [409, "spotify_connection_required"],
  ],
  [
    "an unavailable token service",
    { "/api/token": Response.json({ error: "server_error" }, { status: 503 }) },
    true,
    [502, undefined],
  ],
  [
    "an unavailable playlist service",
    { "/v1/me/playlists": Response.json({}, { status: 503 }) },
    true,
    [502, undefined],
  ],
])
  test(`${name} tells the panel whether connecting Spotify helps`, async (t) => {
    const { response, payload } = await importPlaylists(t, replies, connected);
    assert.deepEqual([response.status, (await response.json()).code], expected);
    assert.equal(payload, undefined);
  });
