import assert from "node:assert/strict";
import test from "node:test";
import {
  readYoutubeCheckpoint,
  validateYoutubePlan,
} from "../lib/catalog/youtube-playlist-queue.ts";
import { largeYoutubePlan, youtubePlan } from "./support/youtube-plans.ts";

const plan = youtubePlan("synthetic");
const largePlan = (count: number) => largeYoutubePlan(plan, count);

test("YouTube plans reject unsafe IDs, duplicates, bindings and counts", () => {
  for (const change of [
    { videoIds: [] },
    { videoIds: ["invalid"] },
    { videoIds: ["00000000001", "00000000001"] },
    { expectedUrl: "http://youtube.com/playlist?list=PLsynthetic001" },
    { artists: 0 },
    { sourceTracks: 1 },
    { title: "" },
  ]) {
    assert.throws(() => validateYoutubePlan({ ...plan, ...change }), /Invalid YouTube plan/);
  }
  validateYoutubePlan(plan);
});

test("the track bound is separate from artist counts and ordered source evidence", () => {
  const full = largePlan(5000);
  validateYoutubePlan(full);
  for (const change of [
    { sourceTracks: 5001, matches: undefined },
    { videoIds: [...full.videoIds, "00000005000"], sourceTracks: 5001, matches: undefined },
    { eligibleArtists: 1001 },
    { matches: full.matches!.slice(0, -1) },
    { videoIds: full.videoIds.toReversed() },
  ])
    assert.throws(() => validateYoutubePlan({ ...full, ...change }), /Invalid YouTube plan/);
});

test("the lease guard accepts both ordered lists only for bounded insert messages", () => {
  const { videoIds } = largePlan(5000);
  const intent = {
    playlistId: "P".repeat(100),
    expectedIds: videoIds,
    beforeIds: videoIds.slice(0, -1),
    position: videoIds.length - 1,
  };
  const rejected = { intent, rejection: { status: 403, reason: "R".repeat(80) } };
  function read(action: string, value: unknown) {
    // Include the spaces Python's default JSON encoder puts after commas and colons.
    return readYoutubeCheckpoint(action, JSON.stringify(value).replace(/[:,]/g, "$& "));
  }
  for (const action of ["insert", "confirm"]) assert.deepEqual(read(action, intent), intent);
  assert.deepEqual(read("insert-rejected", rejected), rejected);
  assert.throws(() => read("metadata", intent), /Invalid provider checkpoint/);
  assert.throws(() => read("insert", [intent, intent]), /Invalid provider checkpoint/);
});
