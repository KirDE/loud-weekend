import { storedRows } from "./support/stored-rows.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  classify,
  dueArtists,
  dueEnrichment,
  freshState,
  run,
} from "../scripts/resolve-artist-identities.mjs";

test("aliases and homonyms fail closed unless one direct cross-provider relation matches", () => {
  const spotify = [
    { id: "correct", name: "Alias", url: "https://open.spotify.com/artist/1234567890123456789012" },
  ];
  const candidates = [
    { id: "one", name: "Canonical", aliases: ["Alias"], spotifyUrls: [spotify[0].url] },
    { id: "homonym", name: "Alias", aliases: [], spotifyUrls: [] },
  ];
  assert.equal(classify("Alias", spotify, candidates).status, "linked");
  candidates[1].spotifyUrls = [spotify[0].url];
  assert.equal(classify("Alias", spotify, candidates).status, "ambiguous");
  assert.equal(classify("Unknown", spotify, []).status, "unresolved");
});

test("checkpoint scheduling skips completed and backs-off retryable artists", () => {
  const state = freshState(["done", "deferred", "next"]);
  state.artists.done.base.status = "linked";
  state.artists.deferred.base.status = "retryable";
  state.artists.deferred.base.nextAttemptAt = "2030-01-01T00:00:00.000Z";
  assert.deepEqual(
    dueArtists(state, Date.parse("2029-01-01T00:00:00.000Z"), 10).map((item) => item.name),
    ["next"],
  );
  state.artists.done.base.status = "complete";
  assert.deepEqual(
    dueEnrichment(state, Date.parse("2029-01-01T00:00:00.000Z"), 10).map((item) => item.name),
    ["done"],
  );
});

/** Looks up `names` while both providers answer every search with all `known` acts. */
async function lookUp(t, names, known) {
  t.mock.method(globalThis, "setTimeout", (callback) => queueMicrotask(callback));
  process.env.SPOTIFY_CLIENT_ID = "test-client";
  process.env.SPOTIFY_CLIENT_SECRET = "test-secret";
  const spotifyUrl = (index) => `https://open.spotify.com/artist/${`${index}`.padStart(22, "0")}`;
  t.mock.method(globalThis, "fetch", async (address) => {
    const url = new URL(address);
    if (url.hostname === "accounts.spotify.com") return Response.json({ access_token: "token" });
    if (url.hostname === "api.spotify.com") {
      const items = known.map((name, index) => ({
        name,
        external_urls: { spotify: spotifyUrl(index) },
      }));
      return Response.json({ artists: { items } });
    }
    assert.equal(url.hostname, "musicbrainz.org");
    if (url.searchParams.has("query"))
      return Response.json({ artists: known.map((name, id) => ({ id, name })) });
    const resource = spotifyUrl(url.pathname.split("/").at(-1));
    return Response.json({ relations: [{ url: { resource } }] });
  });
  const database = storedRows();
  const { state } = await run({ database, store: { save: async () => {} }, names });
  return names.map((name) => {
    const { status, linked, spotify } = state.artists[name];
    return {
      name,
      status,
      linked: linked.map((pair) => pair.musicBrainz.name),
      exact: spotify.filter(({ exactName }) => exactName).map((artist) => artist.name),
    };
  });
}

test("an act is linked only to its own name in every script", async (t) => {
  const names = ["Кино", "Аквариум", "Λεξ", "陰陽座", "ハンド", "バンド", "!!!", "MØL", "ML"];
  assert.deepEqual(
    await lookUp(t, names, names),
    names.map((name) => ({ name, status: "linked", linked: [name], exact: [name] })),
  );
});

test("case, accents, spaces and punctuation do not separate two names", async (t) => {
  const found = await lookUp(t, ["кино", "ac dc", "Motorhead"], ["КИНО", "AC/DC", "Motörhead"]);
  assert.deepEqual(
    found.map(({ linked }) => linked),
    [["КИНО"], ["AC/DC"], ["Motörhead"]],
  );
});

test("a name that no provider knows stays unresolved", async (t) => {
  const names = ["Кино", "陰陽座", "???"];
  assert.deepEqual(
    await lookUp(t, names, ["Аквариум", "!!!"]),
    names.map((name) => ({ name, status: "unresolved", linked: [], exact: [] })),
  );
});
