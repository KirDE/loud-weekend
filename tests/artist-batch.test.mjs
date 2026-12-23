import assert from "node:assert/strict";
import test from "node:test";
import { artistBatch } from "../lib/catalog/artist-batch.ts";

const at = (hour) => new Date(Date.UTC(2026, 0, 1, hour));
const ids = (artists) => artists.map(({ id }) => id);

test("several bounded runs reach a whole catalogue of more than 1000 artists", () => {
  const artists = Array.from({ length: 1237 }, (_, index) => ({ id: `artist-${index}` }));
  const requested = [];
  let failedChecks;
  for (let run = 0; run < 7; run++) {
    const batch = artistBatch({
      artists,
      checkedAt: (artist) => artist.checkedAt,
      failedChecks,
      maxRequests: 200,
    });
    for (const artist of batch.artists) {
      if (artist.checkedAt || !batch.startRequest(artist, at(run))) continue;
      requested.push(artist.id);
      // Every tenth artist never gets an observation.
      if (artists.indexOf(artist) % 10 === 0) continue;
      artist.checkedAt = at(run);
      batch.stored(artist);
    }
    assert.ok(requested.length <= 200 * (run + 1));
    // The caller keeps the failed checks as JSON between two runs.
    failedChecks = JSON.parse(JSON.stringify(batch.failedChecks()));
  }
  assert.deepEqual(requested.slice(0, 1237), ids(artists));
  assert.equal(Object.keys(failedChecks).length, 124);
  // Failed artists are requested again only after all others, the oldest failure first.
  assert.deepEqual(requested.slice(1237, 1240), ["artist-0", "artist-10", "artist-20"]);
});

test("the later of the stored and the failed check decides the order", () => {
  const batch = artistBatch({
    artists: [
      { id: "failed-last", checkedAt: at(1) },
      { id: "stored-last", checkedAt: at(4) },
      { id: "stored", checkedAt: at(2) },
      { id: "never" },
      { id: "failed" },
    ],
    checkedAt: (artist) => artist.checkedAt,
    failedChecks: {
      "failed-last": at(5).toISOString(),
      "stored-last": at(1).toISOString(),
      failed: at(3).toISOString(),
      removed: at(1).toISOString(),
    },
    maxRequests: 1,
  });
  assert.deepEqual(ids(batch.artists), ["never", "stored", "failed", "stored-last", "failed-last"]);

  // Artists that left the catalogue are forgotten, and a refused request leaves no trace.
  const [never, stored] = batch.artists;
  assert.equal(batch.startRequest(never, at(6)), true);
  assert.equal(batch.startRequest(stored, at(6)), false);
  assert.deepEqual(batch.failedChecks(), {
    "failed-last": at(5).toISOString(),
    "stored-last": at(1).toISOString(),
    failed: at(3).toISOString(),
    never: at(6).toISOString(),
  });
});
