import assert from "node:assert/strict";
import test from "node:test";
import {
  spotifyTrackPoliciesForArtists,
  trackPolicyKey,
} from "../lib/catalog/spotify-repertoire.ts";
import { selectionArtists, festivalSpotifyArtists } from "../lib/catalog/selection-artists.ts";
import { storedRows } from "./support/stored-rows.mjs";

const policy = {
  schemaVersion: 1,
  excluded: false,
  reviewedOriginal: true,
  blockedPrimaryNames: ["Other Artist"],
  blockedVersionHints: ["Other Version"],
};
const edition = { festivalSlug: "fixture", editionYear: 2027 };
const artist = {
  id: "fixture-id",
  slug: "act",
  name: "Act",
  aliases: ["Billing"],
  identityState: "UNRESOLVED",
  identities: [],
  links: [],
};
const ready = {
  key: "spotify-track-policy-migration:v1",
  payload: { schemaVersion: 1, ready: true },
};
const fixture = (rows = []) => ({
  rows,
  db: storedRows({
    Artist: [artist],
    OperationalState: ({ key: keys }) => rows.filter(({ key }) => keys.includes(key)),
  }),
});
test("same canonical aliases transport restrictions to festival and personal paths", async () => {
  const { db } = fixture([ready, { key: trackPolicyKey("act"), payload: policy }]);
  const result = await selectionArtists(db, ["Billing"]);
  assert.deepEqual(result[0].trackPolicy, policy);
  assert.equal(result[0].name, "Act");
  assert.deepEqual(
    (await festivalSpotifyArtists(db, ["Billing"])).spotifyTrackPolicies.Billing,
    policy,
  );
  assert.equal((await selectionArtists(db, ["Unknown"]))[0].trackPolicy, undefined);
});
test("scoped overrides isolate editions and malformed overrides fail closed", async () => {
  const scoped = { ...policy, excluded: true };
  const { db, rows } = fixture([
    { key: trackPolicyKey("act"), payload: policy },
    { key: trackPolicyKey("act", edition), payload: scoped },
  ]);
  assert.deepEqual((await spotifyTrackPoliciesForArtists(db, [artist], edition)).act, scoped);
  for (const context of [
    undefined,
    { ...edition, editionYear: 2028 },
    { ...edition, festivalSlug: "other" },
  ])
    assert.deepEqual((await spotifyTrackPoliciesForArtists(db, [artist], context)).act, policy);
  rows[1].payload = { excluded: true };
  await assert.rejects(spotifyTrackPoliciesForArtists(db, [artist], edition));
});
test("cutover blocks both discovery entrypoints before readiness, including malformed markers", async () => {
  for (const rows of [[], [{ ...ready, payload: { schemaVersion: 1, ready: false } }]]) {
    const { db } = fixture(rows);
    await assert.rejects(selectionArtists(db, ["Billing"]), /migration has not been verified/);
    await assert.rejects(
      festivalSpotifyArtists(db, ["Billing"]),
      /migration has not been verified/,
    );
  }
});
