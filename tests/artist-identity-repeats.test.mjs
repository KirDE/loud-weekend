import { storedRows } from "./support/stored-rows.mjs";
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { freshState, run as runJob } from "../scripts/resolve-artist-identities.mjs";

process.env.SPOTIFY_CLIENT_ID = "test-client";
process.env.SPOTIFY_CLIENT_SECRET = "test-secret";

const start = Date.parse("2026-01-01T00:00:00.000Z");
const day = (days) => start + days * 24 * 60 * 60 * 1000;
const iso = (time) => new Date(time).toISOString();
const spotifyUrl = "https://open.spotify.com/artist/1234567890123456789012";

// No job stored a Spotify pause.
const run = (options) => runJob({ database: storedRows(), ...options });

// Name -> { down, refusals, found, links }: Spotify fails, the Retry-After of each request that
// Spotify refuses first, Spotify finds the artist, and the Spotify links of each MusicBrainz
// candidate with this name.
let bands;
let requests;
let pauses;

function respond(address) {
  const url = new URL(address);
  if (url.hostname === "accounts.spotify.com") return { access_token: "test-token" };
  requests.push(url.pathname);
  if (url.hostname === "api.spotify.com") {
    const name = url.searchParams.get("q");
    if (bands[name].down) return new Response(null, { status: 503 });
    const refusal = bands[name].refusals?.shift();
    if (refusal) return new Response(null, { status: 429, headers: refusal });
    const artist = { id: "spotify", name, popularity: 1, external_urls: { spotify: spotifyUrl } };
    return { artists: { items: bands[name].found === false ? [] : [artist] } };
  }
  assert.equal(url.hostname, "musicbrainz.org");
  const name = /^artist:"(.+)"$/.exec(url.searchParams.get("query") ?? "")?.[1];
  if (name)
    return { artists: bands[name].links.map((_, index) => ({ id: `${name}-${index}`, name })) };
  const [band, index] = url.pathname.split("/").at(-1).split("-");
  return { relations: bands[band].links[index].map((resource) => ({ url: { resource } })) };
}

beforeEach((t) => {
  requests = [];
  pauses = [];
  t.mock.method(globalThis, "setTimeout", (callback, ms) => {
    pauses.push(ms);
    queueMicrotask(callback);
  });
  t.mock.method(globalThis, "fetch", async (address) => {
    const reply = respond(address);
    return reply instanceof Response ? reply : Response.json(reply);
  });
});

function memoryStore(payload = {}) {
  return {
    payload,
    async save(value) {
      this.payload = JSON.parse(JSON.stringify(value));
    },
  };
}

const statuses = (store) =>
  Object.fromEntries(
    Object.values(store.payload.artists).map(({ name, status }) => [name, status]),
  );

/** A lookup that was completed; `lookedUpAt` is missing in records of earlier releases. */
const completed = (name, status, lookedUpAt) => ({
  name,
  status,
  base: { status: "complete", attempts: 3 },
  enrichment: { status: "complete", attempts: 1 },
  candidates: { spotify: [], musicBrainz: [] },
  ...(lookedUpAt && { lookedUpAt: iso(lookedUpAt) }),
});
const stateOf = (...artists) => ({
  schemaVersion: 1,
  artists: Object.fromEntries(artists.map((artist) => [artist.name, artist])),
});

test("unresolved and ambiguous artists get a link that a provider added later", async () => {
  bands = {
    Unlinked: { links: [[]] },
    Unlisted: { found: false, links: [[spotifyUrl]] },
    Homonym: { links: [[spotifyUrl], [spotifyUrl]] },
  };
  const names = Object.keys(bands);
  const store = memoryStore();
  await run({ store, names, now: start });
  const first = { Unlinked: "unresolved", Unlisted: "unresolved", Homonym: "ambiguous" };
  assert.deepEqual(statuses(store), first);

  bands = {
    Unlinked: { links: [[spotifyUrl]] },
    Unlisted: { links: [[spotifyUrl]] },
    Homonym: { links: [[spotifyUrl], []] },
  };
  requests = [];
  await run({ store, names, now: day(30) - 1 });
  assert.deepEqual(requests, []);
  assert.deepEqual(statuses(store), first);

  pauses = [];
  const { repeated } = await run({ store, names, now: day(30) });
  assert.deepEqual(statuses(store), { Unlinked: "linked", Unlisted: "linked", Homonym: "linked" });
  assert.deepEqual(repeated, { lookedUp: 3, linked: 3 });
  // One pause for each of the 3 searches and 4 candidates.
  assert.deepEqual(pauses, Array(7).fill(1100));
});

test("new artists come first and repeated lookups fill the batch, oldest first", async () => {
  const names = ["Recent", "Older", "Oldest", "Untimed", "New"];
  bands = Object.fromEntries(names.map((name) => [name, { links: [] }]));
  const store = memoryStore(
    stateOf(
      completed("Recent", "unresolved", day(-29)),
      completed("Older", "unresolved", day(-40)),
      completed("Oldest", "ambiguous", day(-50)),
      completed("Untimed", "unresolved"),
    ),
  );
  const lookedUpNow = (now) =>
    Object.values(store.payload.artists)
      .filter(({ lookedUpAt }) => lookedUpAt === iso(now))
      .map(({ name }) => name)
      .sort();
  const { repeated } = await run({ store, names, limit: 2, now: start });
  assert.deepEqual(lookedUpNow(start), ["New", "Untimed"]);
  assert.deepEqual(repeated, { lookedUp: 1, linked: 0 });
  await run({ store, names, limit: 2, now: start + 1 });
  assert.deepEqual(lookedUpNow(start + 1), ["Older", "Oldest"]);
  requests = [];
  await run({ store, names, limit: 2, now: start + 2 });
  assert.deepEqual(requests, []);
});

test("linked, reviewed and removed artists are not looked up again", async () => {
  bands = {};
  const state = stateOf(
    completed("Linked", "linked", day(-400)),
    completed("Untimed", "linked"),
    completed("Reviewed", "unresolved", day(-400)),
    completed("Removed", "ambiguous", day(-400)),
  );
  const store = memoryStore(structuredClone(state));
  await run({
    store,
    names: ["Linked", "Untimed", "Reviewed"],
    repeatNames: ["Linked", "Untimed"],
    now: start,
  });
  assert.deepEqual(requests, []);
  assert.deepEqual(store.payload, state);
});

test("a failed repeated lookup keeps the retry delays and lets new artists go first", async () => {
  bands = { Old: { down: true, links: [[spotifyUrl]] }, New: { links: [] } };
  const store = memoryStore(stateOf(completed("Old", "unresolved")));
  const failed = await run({ store, names: ["Old"], now: start });
  assert.equal(statuses(store).Old, "retryable");
  assert.equal(store.payload.artists.Old.base.nextAttemptAt, iso(start + 2 * 60 * 60 * 1000));
  assert.deepEqual(failed.repeated, { lookedUp: 0, linked: 0 });

  bands.Old.down = false;
  requests = [];
  await run({ store, names: ["Old"], now: start + 1 });
  assert.deepEqual(requests, []);
  const names = ["Old", "New"];
  await run({ store, names, limit: 1, now: day(1) });
  assert.deepEqual(statuses(store), { Old: "retryable", New: "unresolved" });
  const { repeated } = await run({ store, names, limit: 1, now: day(1) });
  assert.deepEqual(statuses(store), { Old: "linked", New: "unresolved" });
  assert.deepEqual(repeated, { lookedUp: 1, linked: 1 });
});

test("a short Retry-After is respected inside the run", async () => {
  bands = { Limited: { refusals: [{ "Retry-After": "45" }], links: [] }, Next: { links: [] } };
  const store = memoryStore();
  const { providerStopped } = await run({ store, names: Object.keys(bands), now: start });
  assert.deepEqual(pauses, [45_000, 1100, 1100]);
  assert.equal(providerStopped, false);
  assert.deepEqual(statuses(store), { Limited: "unresolved", Next: "unresolved" });
  assert.equal(store.payload.artists.Limited.base.attempts, 1);
});

test("refusals without a Retry-After end the Spotify requests after the last attempt", async () => {
  bands = { Limited: { refusals: Array(4).fill({}), links: [] }, Next: { links: [] } };
  const store = memoryStore();
  const names = Object.keys(bands);
  const { state, providerStopped } = await run({ store, names, now: start });
  assert.deepEqual(requests, Array(4).fill("/v1/search"));
  assert.equal(providerStopped, true);
  assert.deepEqual(state.artists, freshState(names).artists);
  await run({ store, names, now: start + 1 });
  assert.deepEqual(statuses(store), { Limited: "unresolved", Next: "unresolved" });
});
