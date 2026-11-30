import assert from "node:assert/strict";
import test from "node:test";
import {
  parsePlannerState,
  reusePlannerFields,
  serializePlannerState,
} from "../lib/planner-storage.ts";

test("malformed collections do not prevent recovery of independent planner fields", () => {
  const restored = parsePlannerState(
    JSON.stringify({
      favoriteFestivals: null,
      favoriteArtists: ["Legacy Artist", null, "artist:canonical", "Legacy Artist"],
      attendance: { festival: "maybe", bad: false, "invalid key": "going" },
      seasonAttendance: { "2026:festival": "going", "2027:festival": "going", "2028:bad": null },
      playlistFestivals: { festival: true },
      savedFilters: { query: "retained", announcedOnly: true, weekendOnly: null },
      ignored: "not planner data",
    }),
  );
  assert.deepEqual(restored.favoriteFestivals, []);
  assert.deepEqual(restored.favoriteArtists, ["Legacy Artist", "artist:canonical"]);
  assert.deepEqual(restored.attendance, { festival: "maybe" });
  assert.deepEqual(restored.seasonAttendance, { "2026:festival": "going" });
  assert.deepEqual(restored.playlistFestivals, []);
  assert.equal(restored.savedFilters.query, "retained");
  assert.equal(restored.savedFilters.announcedOnly, true);
  assert.equal(restored.savedFilters.weekendOnly, false);
  assert.equal(Object.hasOwn(restored, "ignored"), false);
});

test("invalid JSON roots recover, but an unsupported explicit format is not loaded", () => {
  for (const value of ["null", "[]", "true", "{"]) {
    assert.deepEqual(parsePlannerState(value).favoriteFestivals, []);
  }
  assert.deepEqual(
    parsePlannerState('{"version":1,"favoriteFestivals":["festival"]}').favoriteFestivals,
    ["festival"],
  );
  assert.throws(() => parsePlannerState('{"version":2,"favoriteFestivals":["festival"]}'));
});

test("clearing the last season selection keeps the committed and read-back states equivalent", () => {
  const before = parsePlannerState('{"seasonAttendance":{"2026:festival":"maybe"}}');
  const committed = reusePlannerFields(before, { ...before, seasonAttendance: {} });
  const reread = reusePlannerFields(committed, parsePlannerState(serializePlannerState(committed)));
  assert.strictEqual(reread, committed);
  assert.equal(committed.seasonAttendance, undefined);
});

test("reading stored filters retains identity across property order and detects genuine changes", () => {
  const initial = parsePlannerState("{}");
  const committed = {
    ...initial,
    savedFilters: {
      ...initial.savedFilters,
      query: "Synthetic",
      artistSelection: ["first-artist", "second-artist"],
    },
  };
  const readback = parsePlannerState(serializePlannerState(committed));
  assert.strictEqual(reusePlannerFields(committed, readback), committed);
  const changed = {
    ...readback,
    savedFilters: { ...readback.savedFilters, query: "Other" },
  };
  assert.notStrictEqual(
    reusePlannerFields(committed, changed).savedFilters,
    committed.savedFilters,
  );
});
