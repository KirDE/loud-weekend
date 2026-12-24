import assert from "node:assert/strict";
import test from "node:test";
import * as playlists from "../lib/selection-playlist.ts";

const id = (letter) => letter.repeat(22);
const artist = (name, letter) => ({
  requestedName: name.toLowerCase(),
  name,
  slug: name.toLowerCase(),
  spotifyId: id(letter),
});
const track = (letter, name, artistLetter, artistName) => ({
  id: id(letter),
  uri: "spotify:track:" + id(letter),
  name,
  duration_ms: 180000,
  artists: [{ id: id(artistLetter), name: artistName }],
});
const ghost = artist("Ghost", "G");
const topTracks = `GET /v1/artists/${ghost.spotifyId}/top-tracks`;
const create = "POST /v1/me/playlists";
const add = `POST /v1/playlists/${id("P")}/items`;
const refuse = (status) => () => new Response(null, { status });
const fail = (error) => () => {
  throw error;
};

/** Refuses every call without an answer, as Spotify does for calls that an app may not use. */
function spotify(answers = {}) {
  const calls = [];
  const known = {
    [topTracks]: () => Response.json({ tracks: [track("a", "Studio song", "G", "Ghost")] }),
    [create]: () =>
      Response.json(
        {
          id: id("P"),
          external_urls: { spotify: "https://open.spotify.com/playlist/" + id("P") },
        },
        { status: 201 },
      ),
    [add]: () => Response.json({ snapshot_id: "synthetic" }, { status: 201 }),
    ...answers,
  };
  const request = async (url, init) => {
    const target = new URL(url);
    const name = `${init.method ?? "GET"} ${target.pathname}`;
    calls.push({ name, query: target.searchParams, body: init.body && JSON.parse(init.body) });
    return (known[name] ?? refuse(403))(target);
  };
  return { calls, request, names: () => calls.map((call) => call.name) };
}
const run = (provider, artists = [ghost]) =>
  playlists.createSelectionPlaylist({
    token: "synthetic",
    artists: artists.map((a) => a.requestedName),
    canonicalArtists: artists,
    festivals: ["Synthetic festival"],
    request: provider.request,
  });

test("the playlist is created and filled with the current Spotify calls", async () => {
  const provider = spotify();
  const result = await run(provider);
  assert.equal(result.playlistUrl, "https://open.spotify.com/playlist/" + id("P"));
  assert.deepEqual(provider.names(), [topTracks, create, add]);
  assert.equal(provider.calls[1].body.public, false);
  assert.deepEqual(provider.calls[2].body, { uris: ["spotify:track:" + id("a")] });
});

test("a refused creation is a definite failure and is not repeated", async () => {
  for (const [status, expected] of [
    [400, playlists.SelectionPlaylistRefused],
    [403, playlists.SelectionPlaylistRefused],
    [404, playlists.SelectionPlaylistRefused],
    [429, playlists.SelectionPlaylistRateLimit],
  ]) {
    const provider = spotify({ [create]: refuse(status) });
    await assert.rejects(run(provider), { constructor: expected }, `status ${status}`);
    assert.deepEqual(provider.names(), [topTracks, create]);
  }
});

test("an unanswered creation and every failed track write stay unconfirmed without a repeat", async () => {
  const lost = [
    fail(new TypeError("fetch failed")),
    fail(new DOMException("Synthetic deadline", "TimeoutError")),
    refuse(503),
  ];
  for (const [step, answers] of [
    [create, [...lost, () => new Response("not JSON", { status: 201 })]],
    [add, [...lost, refuse(403), refuse(429)]],
  ])
    for (const answer of answers) {
      const provider = spotify({ [step]: answer });
      await assert.rejects(run(provider), {
        constructor: playlists.SelectionPlaylistWriteUnconfirmed,
      });
      assert.deepEqual(
        provider.names(),
        step === create ? [topTracks, create] : [topTracks, create, add],
      );
    }
});

test("search replaces refused top tracks and keeps only the verified artist ID", async () => {
  const found = {
    Ghost: [
      track("x", "Song of another Ghost", "X", "Ghost"),
      track("z", "Well known song", "G", "Ghost"),
      track("a", "Album song", "G", "Ghost"),
    ],
    Mayhem: [track("m", "Song of another Mayhem", "M", "Mayhem")],
  };
  const search = "GET /v1/search";
  const provider = spotify({
    [topTracks]: refuse(403),
    [search]: ({ searchParams }) =>
      Response.json({
        tracks: { items: found[/^artist:"(.+)"$/.exec(searchParams.get("q"))[1]] },
      }),
  });
  const result = await run(provider, [ghost, artist("Mayhem", "N")]);
  // Without popularity in the replies, Spotify's own order decides.
  assert.deepEqual(provider.calls.at(-1).body, { uris: ["spotify:track:" + id("z")] });
  assert.deepEqual(result.unresolved, ["mayhem"]);
  // Spotify refuses the call, not the artist: the second artist is searched at once.
  assert.deepEqual(provider.names(), [topTracks, search, search, create, add]);
  const { query } = provider.calls[1];
  assert.equal(query.get("type"), "track");
  assert.ok(Number(query.get("limit")) <= 10, "apps under the newer rules may ask for ten at most");

  provider.calls.length = 0;
  await assert.rejects(run(provider, [artist("Mayhem", "N")]), {
    constructor: playlists.SelectionPlaylistNoTracks,
  });
  assert.equal(provider.names().includes(create), false);
});

test("no playlist is created when Spotify refuses the search as well", async () => {
  const provider = spotify({ [topTracks]: refuse(403) });
  await assert.rejects(run(provider));
  assert.deepEqual(provider.names(), [topTracks, "GET /v1/search"]);
});
