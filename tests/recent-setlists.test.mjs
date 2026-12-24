import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  verifiedSetlistMbid,
  recentSongShows,
  withRecentSetlists,
  reserveRecentSetlistRead,
  RecentSetlistRateLimit,
} from "../lib/catalog/recent-setlists.ts";
const mbid = "11111111-2222-4333-8444-555555555555";
const other = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const initial = Date.parse("2026-11-29T12:00:00Z");
const pin = {
  catalogueId: "synthetic-one",
  setlistMbid: mbid,
  spotifyId: "S".repeat(22),
  slug: "synthetic",
  name: "Synthetic",
  requestedName: "Synthetic",
};
const url = "https://www.setlist.fm/setlist/synthetic/2026/example-1234abcd.html";
const evidence = (extra = {}) => ({
  artistId: pin.catalogueId,
  mbid,
  checkedAt: new Date(initial).toISOString(),
  shows: [{ id: "1234abcd", date: "2026-11-28", url, songs: ["Played song"] }],
  ...extra,
});
const provider = (extra = {}) => ({
  setlist: [
    {
      id: "1234abcd",
      eventDate: "28-11-2026",
      url,
      artist: { mbid },
      sets: {
        set: [
          {
            song: [
              { name: "Played song" },
              { name: "Tape", tape: true },
              { name: "Cover", cover: { name: "Other artist" } },
            ],
          },
        ],
      },
      ...extra,
    },
  ],
});
function store() {
  const rows = new Map();
  const operationalState = {
    createMany: async ({ data }) => {
      let count = 0;
      for (const row of data)
        if (!rows.has(row.key)) {
          rows.set(row.key, { ...row, leaseOwner: null, leaseExpiresAt: null });
          count++;
        }
      return { count };
    },
    findMany: async ({ where }) => [...rows.values()].filter((r) => where.key.in.includes(r.key)),
    findUnique: async ({ where }) => rows.get(where.key) ?? null,
    upsert: async ({ where, create, update }) => {
      rows.set(where.key, {
        leaseOwner: null,
        leaseExpiresAt: null,
        ...(rows.get(where.key) ? { ...rows.get(where.key), ...update } : create),
      });
      return rows.get(where.key);
    },
    updateMany: async ({ where, data }) => {
      const row = rows.get(where.key);
      const eligible =
        row &&
        where.OR.some((c) =>
          c.leaseExpiresAt === null
            ? row.leaseExpiresAt === null
            : row.leaseExpiresAt &&
              (c.leaseExpiresAt.lte
                ? row.leaseExpiresAt <= c.leaseExpiresAt.lte
                : row.leaseExpiresAt < c.leaseExpiresAt.lt),
        );
      if (eligible) Object.assign(row, data);
      return { count: eligible ? 1 : 0 };
    },
  };
  return { rows, operationalState };
}
const options = (request, extra = {}) => ({
  apiKey: "synthetic-not-a-real-key",
  request,
  now: () => new Date(initial),
  ...extra,
});
test("canonical setlist pin requires reviewed MBID and any optional setlist pin must agree", () => {
  const a = {
    identityState: "LINKED",
    identities: [
      { provider: "musicbrainz", externalId: mbid },
      { provider: "setlistFm", externalId: mbid },
    ],
  };
  assert.equal(verifiedSetlistMbid(a), mbid);
  assert.equal(verifiedSetlistMbid({ ...a, identities: a.identities.slice(0, 1) }), mbid);
  for (const row of [
    { ...a, identityState: "UNRESOLVED" },
    { ...a, identities: a.identities.slice(1) },
    { ...a, identities: [a.identities[0], { provider: "setlistFm", externalId: other }] },
    { ...a, identities: [...a.identities, a.identities[0]] },
  ])
    assert.equal(verifiedSetlistMbid(row), null);
});
test("fresh evidence must match canonical ID/MBID and dated recent real shows", () => {
  assert.deepEqual(recentSongShows({ ...pin, recentEvidence: evidence() }, new Date(initial)), [
    ["Played song"],
  ]);
  for (const raw of [
    evidence({ artistId: "other-canonical" }),
    evidence({ mbid: other }),
    evidence({ checkedAt: "2026-11-27T00:00:00Z" }),
    evidence({ checkedAt: "2026-11-30T00:00:00Z" }),
    evidence({ shows: [{ ...evidence().shows[0], date: "2026-11-30" }] }),
    evidence({ shows: [{ ...evidence().shows[0], date: "2025-11-28" }] }),
    evidence({ shows: [{ ...evidence().shows[0], date: "2026-02-31" }] }),
    evidence({ shows: [{ ...evidence().shows[0], url: url + "?token=synthetic" }] }),
  ])
    assert.deepEqual(recentSongShows({ ...pin, recentEvidence: raw }, new Date(initial)), []);
});
test("live canonical read persists bounded evidence, omits covers/tapes, warm cache needs no key", async () => {
  const db = store(),
    calls = [];
  const request = async (target, init) => {
    calls.push({ target, init });
    return Response.json(provider());
  };
  const result = await withRecentSetlists(db, [pin, pin], options(request));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, `https://api.setlist.fm/rest/1.0/artist/${mbid}/setlists?p=1`);
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.method, undefined);
  assert.deepEqual(recentSongShows(result[0], new Date(initial)), [["Played song"]]);
  assert.ok(!JSON.stringify([...db.rows]).includes("synthetic-not-a-real-key"));
  const cached = await withRecentSetlists(
    db,
    [pin],
    options(
      () => {
        throw Error("No provider access");
      },
      { apiKey: "" },
    ),
  );
  assert.deepEqual(cached[0].recentEvidence, result[0].recentEvidence);
  const stale = await withRecentSetlists(
    db,
    [pin],
    options(request, { now: () => new Date(initial + 86400000), apiKey: "" }),
  );
  assert.equal(stale[0].recentEvidence, undefined);
});
test("a show whose ID has only seven characters counts like the others", async () => {
  const setlist = ["1234abcd", "234abcd"].map((id) => ({
    ...provider().setlist[0],
    id,
    url: url.replace("1234abcd", id),
  }));
  const [artist] = await withRecentSetlists(
    store(),
    [pin],
    options(async () => Response.json({ setlist })),
  );
  const shows = recentSongShows(artist, new Date(initial));
  assert.deepEqual(shows, [["Played song"], ["Played song"]]);
});
test("personal playlists count recent songs by the rule shared with festival playlists", async () => {
  // tests/test_recent_songs.py checks the festival playlists with the same file.
  const rule = JSON.parse(readFileSync(new URL("fixtures/recent-songs.json", import.meta.url)));
  const setlist = rule.setlist.map((show, index) => ({
    ...show,
    id: "1234abc" + index,
    url: url.replace("1234abcd", "1234abc" + index),
    artist: { mbid },
  }));
  const now = new Date(rule.today + "T12:00:00Z");
  const [artist] = await withRecentSetlists(
    store(),
    [pin],
    options(async () => Response.json({ setlist }), { now: () => now }),
  );
  const counts = {};
  for (const song of recentSongShows(artist, now).flat()) counts[song] = (counts[song] ?? 0) + 1;
  assert.deepEqual(counts, rule.personal);
});
test("missing key/identity and excluded acts do not call a provider or relabel stored descriptors", async () => {
  const request = () => {
    throw Error("Unexpected provider call");
  };
  for (const a of [
    { ...pin, setlistMbid: null },
    { ...pin, catalogueId: null },
    { ...pin, spotifyId: null },
    { ...pin, trackPolicy: { excluded: true } },
    pin,
  ]) {
    const r = await withRecentSetlists(store(), [a], options(request, { apiKey: "" }));
    assert.equal(r[0].recentEvidence, undefined);
  }
});
test("wrong MBID, oversized/malformed responses and provider failure fail before cache publication", async () => {
  for (const response of [
    Response.json(provider({ artist: { mbid: other } })),
    Response.json({ unexpected: true }),
    new Response("fail", { status: 503 }),
    new Response("x".repeat(1000001), { headers: { "content-type": "application/json" } }),
  ]) {
    const db = store();
    await assert.rejects(
      withRecentSetlists(
        db,
        [pin],
        options(async () => response),
      ),
    );
    assert.equal(
      [...db.rows.keys()].some((k) => k.startsWith("recent-setlists:v1:")),
      false,
    );
  }
});
test("provider 429 stores Retry-After across requests and does not shorten it or loop retry", async () => {
  const db = store();
  let reads = 0;
  const request = async () => {
    reads++;
    return new Response(null, { status: 429, headers: { "retry-after": "7200" } });
  };
  await assert.rejects(withRecentSetlists(db, [pin], options(request)), RecentSetlistRateLimit);
  assert.equal(db.rows.get("recent-setlists-api-v1").leaseExpiresAt.getTime(), initial + 7200000);
  await assert.rejects(withRecentSetlists(db, [pin], options(request)), RecentSetlistRateLimit);
  assert.equal(reads, 1);
});
test("reservation is shared, bounded acquisition never requests more than eight cold artists", async () => {
  const db = store();
  let clock = initial,
    reads = 0;
  const artists = Array.from({ length: 20 }, (_, i) => ({ ...pin, catalogueId: `synthetic-${i}` }));
  const result = await withRecentSetlists(
    db,
    artists,
    options(
      async () => {
        reads++;
        return Response.json(provider());
      },
      {
        now: () => new Date(clock),
        wait: async () => {
          clock += 1050;
        },
      },
    ),
  );
  assert.equal(reads, 8);
  assert.equal(result.filter((a) => a.recentEvidence).length, 8);
  const gate = store();
  assert.equal(await reserveRecentSetlistRead(gate, new Date(initial)), true);
  assert.equal(await reserveRecentSetlistRead(gate, new Date(initial)), false);
  assert.equal(await reserveRecentSetlistRead(gate, new Date(initial + 1050)), true);
});

test("ordinary missing setlists cache a negative result; a busy slot is not repeatedly polled", async () => {
  const db = store();
  const result = await withRecentSetlists(
    db,
    [pin],
    options(async () => new Response(null, { status: 404 })),
  );
  assert.deepEqual(result[0].recentEvidence.shows, []);
  const busy = store();
  await reserveRecentSetlistRead(busy, new Date(initial));
  let reservations = 0;
  const original = busy.operationalState.updateMany;
  busy.operationalState.updateMany = async (args) => {
    reservations++;
    return original(args);
  };
  const none = await withRecentSetlists(
    busy,
    Array.from({ length: 20 }, (_, i) => ({ ...pin, catalogueId: `cold-${i}` })),
    options(() => {
      throw Error("Busy must not call provider");
    }),
  );
  assert.equal(reservations, 1);
  assert.equal(
    none.some((a) => a.recentEvidence),
    false,
  );
});

test("pacing cannot start another provider read outside the acquisition budget", async () => {
  let clock = initial,
    reads = 0;
  const result = await withRecentSetlists(
    store(),
    [pin, { ...pin, catalogueId: "second" }],
    options(
      async () => {
        reads++;
        clock = initial + 14999;
        return Response.json(provider());
      },
      {
        now: () => new Date(clock),
        wait: async () => {
          clock += 1050;
        },
      },
    ),
  );
  assert.equal(reads, 1);
  assert.equal(result[1].recentEvidence, undefined);
});
