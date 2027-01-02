import assert from "node:assert/strict";
import test from "node:test";
import { recentSongShows, verifiedSetlistMbid } from "../lib/catalog/recent-setlists.ts";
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
