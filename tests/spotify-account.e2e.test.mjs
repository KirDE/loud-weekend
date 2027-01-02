import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { TRACK_POLICY_MIGRATION_KEY } from "../lib/catalog/spotify-repertoire.ts";
import { db } from "./support/db.ts";
import { decrypt, encrypt } from "../lib/secrets.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { signedInClient } from "./support/site-client.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.AUTH_SECRET = "synthetic-auth-secret-with-at-least-32-characters";
const configuration = {
  SPOTIFY_CLIENT_ID: "integration-client",
  SPOTIFY_CLIENT_SECRET: "integration-secret",
};
Object.assign(process.env, configuration);

const api = "https://api.spotify.com";
const providerId = () => randomBytes(11).toString("hex");

/** Answers the requests to Spotify by method and path. Returns the requests that arrived. */
function answerSpotify(t, answers) {
  const received = [];
  const replies = {
    "POST /api/token": () => ({ access_token: "access-token", refresh_token: "refresh-token" }),
    ...answers,
  };
  t.mock.method(globalThis, "fetch", async (resource, { method = "GET", body } = {}) => {
    const url = new URL(resource);
    assert.match(url.origin, /^https:\/\/(accounts|api)\.spotify\.com$/);
    const request = `${method} ${url.pathname}`;
    received.push({ request, body });
    const answer = await replies[request]?.(url);
    if (answer instanceof Response) return answer;
    return Response.json(answer ?? {}, { status: answer ? 200 : 404 });
  });
  return received;
}

async function connectedAccount() {
  const connection = { spotifyUserId: randomUUID(), encryptedRefreshToken: encrypt("refresh") };
  const email = `spotify-${randomUUID()}@example.test`;
  return signedInClient({ email, spotify: { create: connection } });
}

test.after(() => db.$disconnect());

test("a connection stores the token encrypted, and only for the attempt of this browser", async (t) => {
  const { client, user } = await signedInClient({ email: `${randomUUID()}@example.test` });
  for (const name of Object.keys(configuration)) process.env[name] = "";
  assert.equal((await client.json("/api/spotify/connect")).status, 503);
  Object.assign(process.env, configuration);
  answerSpotify(t, { "GET /v1/me": () => ({ id: "spotify-user-1" }) });
  const connect = async () => {
    const answer = await client.json("/api/spotify/connect");
    assert.equal(answer.status, 302);
    const state = new URL(answer.headers.get("location")).searchParams.get("state");
    assert.ok(state);
    return state;
  };
  const callback = async (state) =>
    (await client.json(`/api/spotify/callback?${new URLSearchParams({ code: "code", state })}`))
      .status;
  await connect();
  assert.equal(await callback("wrong"), 400);
  assert.equal(await callback(await connect()), 302);
  const where = { userId: user.id };
  const { encryptedRefreshToken } = await db.spotifyConnection.findUniqueOrThrow({ where });
  assert.notEqual(encryptedRefreshToken, "refresh-token");
  assert.equal(decrypt(encryptedRefreshToken), "refresh-token");
});

const playlist = (id) => ({
  id,
  name: `Playlist ${id}`,
  external_urls: { spotify: `https://open.spotify.com/playlist/${id}` },
  images: [],
  owner: { id: "owner", display_name: null },
  tracks: { total: 3 },
});
const nextPage = `${api}/v1/me/playlists?limit=50&offset=1`;
const twoPages = (url) =>
  url.searchParams.has("offset")
    ? { items: [playlist("two")], next: null }
    : { items: [playlist("one")], next: nextPage };

const collections = async (client) =>
  (await (await client.json("/api/sync/collections")).json()).document;
const select = (client, revision, payload) =>
  client.json("/api/sync/collections", "PUT", { revision, payload });
const importPlaylists = ({ client, user }, revision, account = user.id) =>
  client.json("/api/spotify/sync", "POST", { revision }, { "X-Sync-Account": account });

/** An account with a selection and with the playlists of a successful import. */
async function importedAccount(t, pages = twoPages) {
  const answers = { "GET /v1/me/playlists": twoPages };
  answerSpotify(t, answers);
  const account = await connectedAccount();
  await select(account.client, 0, { playlistFestivals: ["wacken"] });
  const imported = await importPlaylists(account, 1);
  assert.equal(imported.status, 200);
  t.mock.restoreAll();
  answerSpotify(t, { "GET /v1/me/playlists": pages });
  const connection = () =>
    db.spotifyConnection.findUniqueOrThrow({ where: { userId: account.user.id } });
  const { lastSyncedAt } = await connection();
  const unchanged = async (document) => {
    assert.deepEqual(await collections(account.client), document);
    assert.deepEqual((await connection()).lastSyncedAt, lastSyncedAt);
  };
  return { account, document: (await imported.json()).document, unchanged };
}

test("an import adds the playlists of all pages to the selection", async (t) => {
  const { account, document } = await importedAccount(t);
  const { schemaVersion, playlistFestivals, spotify } = document.payload;
  assert.equal(schemaVersion, 1);
  assert.deepEqual(playlistFestivals, ["wacken"]);
  assert.deepEqual(
    spotify.playlists.map(({ id }) => id),
    ["one", "two"],
  );
  assert.deepEqual(await collections(account.client), document);
});

test("an import for another account or an unknown revision asks Spotify nothing", async (t) => {
  const requests = answerSpotify(t, {});
  const account = await connectedAccount();
  await select(account.client, 0, { playlistFestivals: ["wacken"] });
  const document = await collections(account.client);
  for (const other of ["", "another-synthetic-account"]) {
    const answer = await importPlaylists(account, 1, other);
    assert.equal(answer.status, 409);
    assert.equal((await answer.json()).error, "The signed-in account changed.");
  }
  assert.equal((await importPlaylists(account, undefined)).status, 400);
  assert.equal((await importPlaylists(account, 0)).status, 409);
  assert.deepEqual(requests, []);
  assert.deepEqual(await collections(account.client), document);
});

test("a change of the selection keeps the imported playlists", async (t) => {
  const { account, document } = await importedAccount(t);
  const { spotify } = document.payload;
  const { client } = account;
  const change = async (revision, payload) => {
    const answer = await select(client, revision, payload);
    assert.equal(answer.status, 200);
    return (await answer.json()).document.payload;
  };
  // A client from before the import knows only the selection.
  const festivals = ["wacken", "graspop"];
  const normal = await change(2, { playlistFestivals: festivals });
  assert.deepEqual(normal, { schemaVersion: 1, playlistFestivals: festivals, spotify });
  const merged = { schemaVersion: 1, playlistFestivals: ["reading"], spotify: null };
  assert.deepEqual(await change(3, merged), { ...merged, spotify });
  assert.equal((await select(client, 3, { playlistFestivals: [] })).status, 409);

  // Earlier releases stored the import alone.
  await db.syncDocument.update({
    where: { id: document.id },
    data: { payload: { source: "spotify", ...spotify } },
  });
  const migrated = await change(4, { playlistFestivals: ["reading"] });
  assert.deepEqual(migrated, { ...merged, spotify });
});

test("two first selections at once end in a conflict, not in an error", async () => {
  const { client } = await connectedAccount();
  const answers = await Promise.all(
    ["a", "b"].map((slug) => select(client, 0, { playlistFestivals: [slug] })),
  );
  assert.deepEqual(answers.map(({ status }) => status).sort(), [201, 409]);
});

for (const [name, answer] of [
  ["an unavailable Spotify", () => Response.json({}, { status: 503 })],
  ["an unexpected answer", () => ({ items: null, next: null })],
  [
    "a next page on another site",
    () => ({ items: [], next: "https://untrusted.example/v1/me/playlists" }),
  ],
])
  test(`${name} keeps the last good import and its time`, async (t) => {
    const { account, document, unchanged } = await importedAccount(t, answer);
    assert.equal((await importPlaylists(account, document.revision)).status, 502);
    await unchanged(document);
  });

test("an import loses against a selection that another device saves meanwhile", async (t) => {
  let saved;
  const { account, document, unchanged } = await importedAccount(t, async (url) => {
    const payload = { playlistFestivals: ["concurrent-selection"] };
    saved ??= (await (await select(account.client, document.revision, payload)).json()).document;
    return twoPages(url);
  });
  assert.equal((await importPlaylists(account, document.revision)).status, 409);
  assert.deepEqual(saved.payload.playlistFestivals, ["concurrent-selection"]);
  await unchanged(saved);
});

test("an import is not stored when another Spotify account was connected meanwhile", async (t) => {
  const { account, document, unchanged } = await importedAccount(t, async (url) => {
    await db.spotifyConnection.update({
      where: { userId: account.user.id },
      data: { spotifyUserId: randomUUID() },
    });
    return twoPages(url);
  });
  assert.equal((await importPlaylists(account, document.revision)).status, 409);
  await unchanged(document);
});

/** The answers of Spotify for one artist with one song, and for a new playlist. */
function answerSelection(t, { id, name }) {
  const track = "T".repeat(22);
  const created = "P".repeat(22);
  const requests = answerSpotify(t, {
    [`GET /v1/artists/${id}/top-tracks`]: () => ({
      tracks: [
        {
          id: track,
          uri: `spotify:track:${track}`,
          name: "Synthetic verified studio song",
          duration_ms: 180000,
          popularity: 1,
          artists: [{ id, name }],
        },
      ],
    }),
    "POST /v1/me/playlists": () => ({
      id: created,
      external_urls: { spotify: `https://open.spotify.com/playlist/${created}` },
    }),
    [`POST /v1/playlists/${created}/items`]: () => ({ snapshot_id: "synthetic" }),
  });
  return {
    reads: () => requests.filter(({ request }) => request.startsWith("GET")).length,
    writes: () =>
      requests.filter(({ request }) => request.startsWith("POST /v1")).map(({ body }) => body),
  };
}
const policiesReady = (ready) =>
  ready
    ? db.operationalState.upsert({
        where: { key: TRACK_POLICY_MIGRATION_KEY },
        create: {
          key: TRACK_POLICY_MIGRATION_KEY,
          payload: { schemaVersion: 1, ready: true },
        },
        update: { payload: { schemaVersion: 1, ready: true } },
      })
    : db.operationalState.deleteMany({ where: { key: TRACK_POLICY_MIGRATION_KEY } });

/** A name that no artist of an earlier run on this database has. */
const unique = (name) => `${name} ${randomUUID()}`;
async function addArtist(name, data = {}) {
  const id = providerId();
  const url = `https://open.spotify.com/artist/${id}`;
  const { slug } = await db.artist.create({
    data: {
      slug: randomUUID(),
      name,
      identityState: "LINKED",
      recentSetlists: [],
      freshness: {},
      identities: { create: { provider: "spotify", externalId: id } },
      links: { create: { label: "Spotify", source: "spotify", url, verified: true } },
      ...data,
    },
  });
  return { id, name, slug };
}
/** The route reports each of these refusals in the log of the server. */
const hideServerLog = (t) => t.mock.method(console, "error", () => {});
const createPlaylist = async (artists) =>
  (await connectedAccount()).client.json("/api/spotify/selection-playlist", "POST", {
    artists,
    festivals: ["Synthetic"],
  });

test("no playlist is created before the track rules are stored", async (t) => {
  hideServerLog(t);
  const artist = await addArtist(unique("Synthetic Not Ready"));
  const spotify = answerSelection(t, artist);
  await policiesReady(false);
  assert.equal((await createPlaylist([artist.name])).status, 502);
  assert.equal(spotify.reads(), 0);
  assert.deepEqual(spotify.writes(), []);
});

test("an artist that is selected by several names is one artist of the playlist", async (t) => {
  await policiesReady(true);
  const alias = unique("Synthetic Route Alias");
  const artist = await addArtist(unique("Synthetic Selection Route"), { aliases: [alias] });
  const spotify = answerSelection(t, artist);
  const names = [artist.name, artist.name, artist.name.toLowerCase(), alias, alias];
  const answer = await createPlaylist(names);
  assert.equal(answer.status, 200);
  const { artistCount, trackCount, unresolved } = await answer.json();
  assert.deepEqual([artistCount, trackCount, unresolved], [1, 1, []]);
  assert.equal(spotify.reads(), 1);
  const [created, songs, ...others] = spotify.writes();
  assert.ok(created);
  assert.deepEqual(JSON.parse(songs), { uris: [`spotify:track:${"T".repeat(22)}`] });
  assert.deepEqual(others, []);
});

test("an excluded artist gets no playlist", async (t) => {
  hideServerLog(t);
  await policiesReady(true);
  const artist = await addArtist(unique("Synthetic Curated Exclusion"));
  const payload = {
    schemaVersion: 1,
    excluded: true,
    reviewedOriginal: false,
    blockedPrimaryNames: [],
    blockedVersionHints: [],
  };
  const key = `spotify-track-policy:${artist.slug}`;
  await db.operationalState.create({ data: { key, payload } });
  const spotify = answerSelection(t, artist);
  const answer = await createPlaylist([artist.name]);
  assert.equal(answer.status, 409);
  assert.equal((await answer.json()).code, "no_suitable_tracks");
  assert.deepEqual(spotify.writes(), []);
});

test("a name that belongs to two artists gets no playlist", async (t) => {
  hideServerLog(t);
  await policiesReady(true);
  const shared = unique("Synthetic Ambiguous Route");
  for (const name of ["Synthetic Other One", "Synthetic Other Two"])
    await addArtist(unique(name), { aliases: [shared], identityState: "UNRESOLVED" });
  const spotify = answerSelection(t, { id: providerId(), name: shared });
  const answer = await createPlaylist([shared, shared]);
  assert.equal(answer.status, 409);
  assert.equal((await answer.json()).code, "no_suitable_tracks");
  assert.equal(spotify.reads(), 0);
  assert.deepEqual(spotify.writes(), []);
});
