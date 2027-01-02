import assert from "node:assert/strict";
import test from "node:test";
import {
  spotifyRepertoireSchema,
  spotifyRepertoiresForArtists,
  REPERTOIRE_PROFILE_PREFIX as P,
  REPERTOIRE_BINDING_PREFIX as B,
  repertoireBindingKey,
} from "../lib/catalog/spotify-repertoire.ts";
import { storedRows } from "./support/stored-rows.mjs";

export const profile = {
  schemaVersion: 1,
  key: "joint-act:v1",
  artistSlugs: ["joint-act"],
  setlistArtist: "Anchor",
  searchArtists: [
    { id: "a".repeat(22), name: "Anchor" },
    { id: "b".repeat(22), name: "Singer" },
    { id: "c".repeat(22), name: "Singer & Band" },
  ],
  anchorArtistIds: ["a".repeat(22)],
  collaborationArtistIds: ["b".repeat(22), "c".repeat(22)],
  albumIds: ["d".repeat(22)],
  sourceUrls: ["https://open.spotify.com/album/" + "d".repeat(22)],
};

test("one live act may have N reviewed search identities, not equivalent identity aliases", () => {
  assert.equal(spotifyRepertoireSchema.parse(profile).searchArtists.length, 3);
  assert.equal(
    spotifyRepertoireSchema.parse({
      ...profile,
      searchArtists: [...profile.searchArtists, { id: "e".repeat(22), name: "Band" }],
      collaborationArtistIds: [...profile.collaborationArtistIds, "e".repeat(22)],
    }).searchArtists.length,
    4,
  );
  assert.throws(() =>
    spotifyRepertoireSchema.parse({ ...profile, anchorArtistIds: ["b".repeat(22)] }),
  );
  assert.throws(() =>
    spotifyRepertoireSchema.parse({
      ...profile,
      searchArtists: [profile.searchArtists[0], profile.searchArtists[0]],
    }),
  );
  assert.throws(() => spotifyRepertoireSchema.parse({ ...profile, albumIds: [] }));
});

test("edition overrides stay out of other years, festivals and context-free selections", async () => {
  const edition = { festivalSlug: "synthetic", editionYear: 2027 };
  const scoped = { ...profile, key: "scoped:v1" };
  const rows = [
    { key: B + "joint-act", payload: { profileKey: profile.key } },
    { key: P + profile.key, payload: profile },
    { key: repertoireBindingKey("joint-act", edition), payload: { profileKey: scoped.key } },
    { key: P + scoped.key, payload: scoped },
  ];
  const acts = [{ slug: "joint-act", name: "Act" }];
  assert.deepEqual(
    (await spotifyRepertoiresForArtists(fixture(rows).db, acts, edition))["joint-act"],
    scoped,
  );
  for (const context of [
    undefined,
    { ...edition, editionYear: 2028 },
    { ...edition, festivalSlug: "other" },
  ])
    assert.deepEqual(
      (await spotifyRepertoiresForArtists(fixture(rows).db, acts, context))["joint-act"],
      profile,
    );
  const onlyScoped = rows.slice(2);
  assert.deepEqual(await spotifyRepertoiresForArtists(fixture(onlyScoped).db, acts), {});
  // A missing or invalid override cannot silently widen to the global repertoire.
  for (const broken of [
    rows.slice(0, 3),
    rows.map((r) =>
      r.key === P + scoped.key ? { ...r, payload: { ...scoped, albumIds: [] } } : r,
    ),
  ])
    await assert.rejects(spotifyRepertoiresForArtists(fixture(broken).db, acts, edition));
  for (const context of [
    { ...edition, festivalSlug: "bad:scope" },
    { ...edition, editionYear: 2027.5 },
  ])
    await assert.rejects(spotifyRepertoiresForArtists(fixture(rows).db, acts, context));
});

function fixture(rows) {
  const requests = [];
  const OperationalState = ({ key: keys }) => {
    requests.push(keys);
    return rows.filter(({ key }) => keys.includes(key));
  };
  return { requests, db: storedRows({ OperationalState }) };
}

test(
  "worker transport reads only bindings for actual lineup artis" +
    "ts; unrelated profiles remain untouched",
  async () => {
    const f = fixture([
      { key: B + "joint-act", payload: { profileKey: profile.key } },
      { key: P + profile.key, payload: profile },
      { key: B + "unrelated", payload: { invalid: true } },
      { key: P + "unrelated", payload: { invalid: true } },
    ]);
    const result = await spotifyRepertoiresForArtists(f.db, [
      { slug: "joint-act", name: "One live act" },
      { slug: "solo", name: "Solo" },
    ]);
    assert.deepEqual(Object.keys(result), ["joint-act"]);
    assert.deepEqual(result["joint-act"], profile);
    assert.deepEqual(f.requests, [[B + "joint-act", B + "solo"], [P + profile.key]]);
  },
);

test("normal unprofiled artists preserve the old worker path", async () => {
  const f = fixture([]);
  assert.deepEqual(await spotifyRepertoiresForArtists(f.db, [{ slug: "solo", name: "Solo" }]), {});
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await spotifyRepertoiresForArtists(f.db, []), {});
  assert.equal(f.requests.length, 1);
});

test("missing, invalid and wrongly assigned profiles fail closed instead of fuzzy catalog fallback", async () => {
  for (const rows of [
    [{ key: B + "joint-act", payload: { profileKey: profile.key } }],
    [
      { key: B + "joint-act", payload: { profileKey: profile.key } },
      { key: P + profile.key, payload: { ...profile, artistSlugs: ["other"] } },
    ],
    [
      { key: B + "joint-act", payload: { profileKey: profile.key } },
      { key: P + profile.key, payload: { ...profile, key: "wrong-key" } },
    ],
    [
      { key: B + "joint-act", payload: { profileKey: profile.key } },
      { key: P + profile.key, payload: { ...profile, albumIds: [] } },
    ],
  ])
    await assert.rejects(
      spotifyRepertoiresForArtists(fixture(rows).db, [{ slug: "joint-act", name: "Joint" }]),
    );
});

test("one reviewed artist is album-bounded without inventing a canonical identity", async () => {
  const single = {
    ...profile,
    searchArtists: [profile.searchArtists[0]],
    collaborationArtistIds: [],
  };
  assert.deepEqual(spotifyRepertoireSchema.parse(single), single);
  for (const invalid of [
    { ...single, searchArtists: profile.searchArtists },
    {
      ...single,
      searchArtists: profile.searchArtists,
      anchorArtistIds: profile.searchArtists.map((artist) => artist.id),
    },
    { ...single, albumIds: [] },
    { ...single, searchArtists: [] },
    { ...single, anchorArtistIds: ["z".repeat(22)] },
    { ...single, collaborationArtistIds: single.anchorArtistIds },
  ])
    assert.throws(() => spotifyRepertoireSchema.parse(invalid));
  const rows = [
    { key: B + "joint-act", payload: { profileKey: single.key } },
    { key: P + single.key, payload: single },
  ];
  const result = await spotifyRepertoiresForArtists(fixture(rows).db, [
    { slug: "joint-act", name: "Ambiguous billing" },
  ]);
  assert.deepEqual(result["joint-act"], single);
});
