import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { selectionArtists } from "../lib/catalog/selection-artists.ts";
import { createSelectionPlaylist } from "../lib/selection-playlist.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient(),
  suffix = randomUUID(),
  created: string[] = [],
  keys: string[] = [];
// Shared disposable DB fixture: this is not a production cutover.
test.before(async () => {
  await db.operationalState.upsert({
    where: { key: "spotify-track-policy-migration:v1" },
    create: {
      key: "spotify-track-policy-migration:v1",
      payload: { schemaVersion: 1, ready: true },
    },
    update: {},
  });
});

const providerId = () => randomUUID().replaceAll("-", "").slice(0, 22);
async function artist(name: string, verified = false, alias: string[] = []) {
  const id = providerId(),
    slug = "selection-" + randomUUID();
  const row = await db.artist.create({
    data: {
      slug,
      name,
      aliases: alias,
      genres: [],
      identityState: "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      identities: { create: { provider: "spotify", externalId: id } },
      links: {
        create: {
          label: "Spotify",
          source: "spotify",
          url: "https://open.spotify.com/artist/" + id,
          verified,
        },
      },
    },
  });
  created.push(row.id);
  return { ...row, providerId: id };
}
test.after(async () => {
  await db.operationalState.deleteMany({ where: { key: { in: keys } } });
  await db.artist.deleteMany({ where: { id: { in: created } } });
  await db.$disconnect();
});
test("canonical DB identity/verified link and alias drive selection without fuzzy provider search", async () => {
  const name = "Synthetic Selection " + suffix,
    alias = "Synthetic Alias " + suffix,
    row = await artist(name, true, [alias]);
  const requested = [alias, alias, alias.toLowerCase(), name];
  const resolved = await selectionArtists(databaseOf(db), requested);
  assert.equal(resolved.length, 2);
  assert.equal(resolved[0].spotifyId, row.providerId);
  assert.equal(resolved[0].name, name);
  const trackId = providerId(),
    calls: { url: string; method?: string }[] = [];
  const value = await createSelectionPlaylist({
    token: "synthetic",
    artists: requested,
    festivals: ["Synthetic"],
    canonicalArtists: resolved,
    request: async (url, init) => {
      calls.push({ url, method: init?.method });
      if (url.includes("/artists/" + row.providerId + "/top-tracks"))
        return Response.json({
          tracks: [
            {
              id: trackId,
              uri: "spotify:track:" + trackId,
              name: "Synthetic verified song",
              duration_ms: 180000,
              artists: [{ id: row.providerId, name }],
              popularity: 1,
            },
          ],
        });
      if (url.endsWith("/me/playlists"))
        return Response.json({
          id: "P".repeat(22),
          external_urls: { spotify: "https://open.spotify.com/playlist/" + "P".repeat(22) },
        });
      if (init?.method === "POST") return Response.json({ snapshot_id: "synthetic" });
      throw new Error("Unexpected Spotify request");
    },
  });
  assert.equal(value.trackCount, 1);
  assert.deepEqual(value.unresolved, []);
  assert(calls.every((c) => !c.url.includes("/search")));
});
test(
  "DB alias ambiguity and LINKED without verified provider agre" +
    "ement remain unresolved before provider work",
  async () => {
    const alias = "Synthetic Shared Alias " + suffix;
    await artist("Synthetic First " + suffix, true, [alias]);
    await artist("Synthetic Second " + suffix, true, [alias]);
    const unverified = await artist("Synthetic Unverified " + suffix, false);
    const resolved = await selectionArtists(databaseOf(db), [
      alias,
      unverified.name,
      "Synthetic Missing " + suffix,
    ]);
    assert(resolved.every((a) => a.spotifyId === null && a.repertoire === undefined));
    let calls = 0;
    await assert.rejects(
      createSelectionPlaylist({
        token: "synthetic",
        artists: resolved.map((a) => a.requestedName),
        festivals: ["Synthetic"],
        canonicalArtists: resolved,
        request: async () => {
          calls++;
          throw new Error("Must not call provider");
        },
      }),
      /could not resolve/,
    );
    assert.equal(calls, 0);
  },
);
test(
  "durable repertoire binding is transported without merging ar" +
    "tist identities and invalid bindings fail closed",
  async () => {
    const row = await artist("Synthetic Composite " + suffix, false),
      key = "selection-" + suffix;
    const profile = {
      schemaVersion: 1,
      key,
      artistSlugs: [row.slug],
      setlistArtist: row.name,
      searchArtists: [
        { id: providerId(), name: "Synthetic Anchor" },
        { id: providerId(), name: "Synthetic Collaborator" },
      ],
      anchorArtistIds: [] as string[],
      collaborationArtistIds: [] as string[],
      albumIds: [providerId()],
      sourceUrls: ["https://evidence.example.test/reviewed-release"],
    };
    profile.anchorArtistIds = [profile.searchArtists[0].id];
    profile.collaborationArtistIds = [profile.searchArtists[1].id];
    const profileKey = "spotify-repertoire-profile:" + key,
      bindingKey = "spotify-repertoire-binding:" + row.slug;
    keys.push(profileKey, bindingKey);
    await db.operationalState.create({ data: { key: profileKey, payload: profile } });
    await db.operationalState.create({ data: { key: bindingKey, payload: { profileKey: key } } });
    const [resolved] = await selectionArtists(databaseOf(db), [row.name]);
    assert.deepEqual(resolved.repertoire, profile);
    assert.equal(resolved.spotifyId, null);
    await db.operationalState.update({
      where: { key: profileKey },
      data: { payload: { ...profile, artistSlugs: ["different-reviewed-act"] } },
    });
    await assert.rejects(
      selectionArtists(databaseOf(db), [row.name]),
      /Missing or mismatched repertoire binding/,
    );
  },
);

test("reviewed canonical MBID drives cached recent evidence and global reservation is atomic", async () => {
  const { withRecentSetlists, recentSongShows, reserveRecentSetlistRead } =
    await import("../lib/catalog/recent-setlists.ts");
  const row = await artist("Recent canonical " + suffix, true);
  const mbid = randomUUID();
  await db.artistIdentity.createMany({
    data: [
      { artistId: row.id, provider: "musicbrainz", externalId: mbid },
      { artistId: row.id, provider: "setlistFm", externalId: mbid },
    ],
  });
  const [resolved] = await selectionArtists(databaseOf(db), [row.name]);
  assert.equal(resolved.catalogueId, row.id);
  assert.equal(resolved.setlistMbid, mbid);
  const globalKey = "recent-setlists-api-v1";
  keys.push(globalKey, "recent-setlists:v1:" + row.id + ":" + mbid);
  await db.operationalState.deleteMany({ where: { key: globalKey } });
  const now = new Date();
  const reservations = await Promise.all(
    Array.from({ length: 20 }, () => reserveRecentSetlistRead(databaseOf(db), now)),
  );
  assert.equal(reservations.filter(Boolean).length, 1);
  await db.operationalState.update({ where: { key: globalKey }, data: { leaseExpiresAt: null } });
  const date = now.toISOString().slice(0, 10).split("-").reverse().join("-");
  let reads = 0;
  const [ready] = await withRecentSetlists(databaseOf(db), [resolved], {
    apiKey: "synthetic",
    now: () => now,
    request: async () => {
      reads++;
      return Response.json({
        setlist: [
          {
            id: "1234abcd",
            url: "https://www.setlist.fm/setlist/synthetic/2026/example-1234abcd.html",
            eventDate: date,
            artist: { mbid },
            sets: { set: [{ song: [{ name: "Verified song" }] }] },
          },
        ],
      });
    },
  });
  assert.deepEqual(recentSongShows(ready, now), [["Verified song"]]);
  assert.equal(reads, 1);
  const [cached] = await withRecentSetlists(databaseOf(db), [resolved], {
    apiKey: "",
    now: () => now,
  });
  assert.deepEqual(cached.recentEvidence, ready.recentEvidence);
  await db.artistIdentity.update({
    where: { artistId_provider: { artistId: row.id, provider: "setlistFm" } },
    data: { externalId: randomUUID() },
  });
  const [mismatch] = await selectionArtists(databaseOf(db), [row.name]);
  assert.equal(mismatch.setlistMbid, null);
  const [unresolved] = await withRecentSetlists(databaseOf(db), [mismatch], { apiKey: "" });
  assert.equal(unresolved.recentEvidence, undefined);
});

test("same-name DB artists retain distinct verified IDs and independent track policy", async () => {
  const name = "Synthetic Shared Display " + suffix;
  const first = await artist(name, true);
  const second = await artist(name, true);
  const blocked = {
    schemaVersion: 1,
    excluded: true,
    reviewedOriginal: false,
    blockedPrimaryNames: [],
    blockedVersionHints: [],
  };
  const selected = { ...blocked, excluded: false, strictPrimary: true };
  for (const [row, payload] of [
    [first, blocked],
    [second, selected],
  ] as const) {
    const key = "spotify-track-policy:" + row.slug;
    await db.operationalState.create({ data: { key, payload } });
    keys.push(key);
  }

  const [left, right] = await selectionArtists(databaseOf(db), {
    slugs: [first.slug, second.slug, first.slug],
  });
  assert.equal(left.spotifyId, first.providerId);
  assert.equal(right.spotifyId, second.providerId);
  assert.deepEqual(left.trackPolicy, blocked);
  assert.deepEqual(right.trackPolicy, selected);
  assert.equal((await selectionArtists(databaseOf(db), [name]))[0].slug, null);
});
