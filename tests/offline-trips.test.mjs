import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchOfflineTrip,
  listOfflineTrips,
  offlineTripCopy,
  offlineTripFailure,
  offlineTripKey,
  parseOfflineTrip,
  readOfflineTrip,
  saveOfflineTrip,
} from "../public/offline-trips.mjs";

function memoryStorage() {
  const data = new Map();
  return {
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  };
}

const updatedAt = "2026-11-01T12:00:00.000Z";
const fact = {
  version: 1,
  slug: "festival",
  year: 2027,
  name: "Sample Festival",
  startDate: "2027-06-10",
  endDate: "2027-06-12",
  location: "Sample City",
  updatedAt,
  timetable: [
    {
      date: "2027-06-10",
      start: "20:30",
      stage: "Main",
      artist: "Artist",
      timeZone: "Europe/Berlin",
      status: "cancelled",
      checkedAt: updatedAt,
    },
  ],
};

test("trip storage retains only public allowlisted fields and is edition scoped", () => {
  const storage = memoryStorage();
  storage.setItem("unrelated", "private");
  const value = saveOfflineTrip(
    storage,
    {
      ...fact,
      internal: "not stored",
      timetable: [{ ...fact.timetable[0], sourceUrl: "not stored" }],
    },
    updatedAt,
  );
  assert.deepEqual(value, { savedAt: updatedAt, trip: fact });
  assert.deepEqual(readOfflineTrip(storage, "festival", 2027), value);
  assert.equal(readOfflineTrip(storage, "festival", 2028), null);
  assert.deepEqual(listOfflineTrips(storage), [value]);

  const next = { ...fact, year: 2028, startDate: null, endDate: null, timetable: [] };
  saveOfflineTrip(storage, next, updatedAt);
  storage.removeItem(offlineTripKey("festival", 2028));
  assert.equal(listOfflineTrips(storage).length, 1);
  assert.equal(storage.getItem("unrelated"), "private");
});

test("bad input, quota errors and wrong-key records never replace the last good download", () => {
  const storage = memoryStorage();
  const saved = saveOfflineTrip(storage, fact, updatedAt);
  const bad = { ...fact, startDate: "2027-02-30" };
  assert.equal(parseOfflineTrip(bad), null);
  assert.throws(() => saveOfflineTrip(storage, bad));
  const invalidSlot = { ...fact, timetable: [{ ...fact.timetable[0], checkedAt: null }] };
  assert.equal(parseOfflineTrip(invalidSlot), null);
  storage.setItem(offlineTripKey("festival", 2028), JSON.stringify(saved));
  assert.deepEqual(listOfflineTrips(storage), [saved]);
  storage.setItem = () => {
    throw new DOMException("Full", "QuotaExceededError");
  };
  assert.throws(() => saveOfflineTrip(storage, { ...fact, name: "new" }), {
    name: "QuotaExceededError",
  });
  assert.deepEqual(readOfflineTrip(storage, "festival", 2027), saved);
});

test("legacy offline copies omit out-of-range performances without losing trip details", () => {
  const storage = memoryStorage();
  const trip = {
    ...fact,
    startDate: "2027-12-31",
    endDate: "2028-01-01",
    timetable: ["2027-12-30", "2027-12-31", "2028-01-01", "2028-01-02"].map((date) => ({
      ...fact.timetable[0],
      date,
    })),
  };
  const key = offlineTripKey(trip.slug, trip.year);
  storage.setItem(key, JSON.stringify({ trip, savedAt: updatedAt }));
  const [read] = listOfflineTrips(storage);
  assert.equal(read.trip.name, trip.name);
  assert.equal(read.savedAt, updatedAt);
  assert.deepEqual(
    read.trip.timetable.map((row) => row.date),
    ["2027-12-31", "2028-01-01"],
  );
  assert.deepEqual(readOfflineTrip(storage, trip.slug, trip.year), read);
});

test("a download keeps a set after midnight of the last night only", async (t) => {
  const night = { ...fact.timetable[0], date: "2027-06-13", start: "05:59" };
  const respond = (row) =>
    t.mock.method(globalThis, "fetch", async () => Response.json({ ...fact, timetable: [row] }));
  respond(night);
  const trip = await fetchOfflineTrip("", fact.slug, fact.year);
  assert.deepEqual(trip.timetable, [night]);
  for (const outside of [
    { ...night, start: "06:00" },
    { ...night, date: "2027-06-10" },
  ]) {
    respond(outside);
    await assert.rejects(fetchOfflineTrip("", fact.slug, fact.year), /Unexpected trip download/);
  }
});

test("a fresh trip response with an out-of-range performance is not usable as an update", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      ...fact,
      timetable: [{ ...fact.timetable[0], date: "2027-06-13" }],
    }),
  );
  await assert.rejects(fetchOfflineTrip("", fact.slug, fact.year), /Unexpected trip download/);
});

test("only a 404 says that the edition is no longer published", async (t) => {
  const failure = () =>
    fetchOfflineTrip("", fact.slug, fact.year).then(assert.fail, offlineTripFailure);
  for (const [status, reason] of [
    [404, "withdrawn"],
    [410, "unavailable"],
    [503, "unavailable"],
  ]) {
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
    assert.equal(await failure(), reason, `HTTP ${status}`);
  }
  t.mock.method(globalThis, "fetch", () => Promise.reject(new TypeError("offline")));
  assert.equal(await failure(), "unavailable");
  for (const copy of Object.values(offlineTripCopy)) {
    assert.ok(copy.withdrawn);
    assert.notEqual(copy.withdrawn, copy.unavailable);
  }
});

test("trip download cancels an oversized response even without Content-Length", async (t) => {
  let cancelled = false;
  const chunks = [
    new TextEncoder().encode(JSON.stringify(fact)),
    new Uint8Array(192 * 1024).fill(32),
  ];
  const body = new ReadableStream(
    {
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(body, {
        headers: { "Content-Type": "application/json" },
      }),
  );
  await assert.rejects(fetchOfflineTrip("", fact.slug, fact.year), /Trip download too large/);
  assert.ok(cancelled);
  assert.equal(body.locked, false);
});

test("trip download decodes a multibyte character split across response chunks", async (t) => {
  const trip = { ...fact, name: "Sample Festival 🎸" };
  const bytes = new TextEncoder().encode(JSON.stringify(trip));
  const split = bytes.indexOf(0xf0) + 1;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(body, {
        headers: { "Content-Type": "application/json" },
      }),
  );
  assert.deepEqual(await fetchOfflineTrip("", trip.slug, trip.year), trip);
});

test("a download with an invalid time zone cannot replace a valid saved schedule", async (t) => {
  const trip = { ...fact, timetable: [{ ...fact.timetable[0], timeZone: "City/Unknown" }] };
  t.mock.method(globalThis, "fetch", async () => Response.json(trip));
  const storage = memoryStorage();
  const saved = saveOfflineTrip(storage, fact, updatedAt);
  await assert.rejects(async () => {
    saveOfflineTrip(storage, await fetchOfflineTrip("", fact.slug, fact.year), updatedAt);
  }, /Unexpected trip download/);
  assert.deepEqual(readOfflineTrip(storage, fact.slug, fact.year), saved);

  // Older stored copies still expose their public trip details, not the unusable time.
  storage.setItem(
    offlineTripKey(fact.slug, fact.year),
    JSON.stringify({ trip, savedAt: updatedAt }),
  );
  assert.deepEqual(readOfflineTrip(storage, fact.slug, fact.year), {
    savedAt: updatedAt,
    trip: { ...fact, timetable: [] },
  });
});

test("a download with dates in reverse order cannot replace a valid saved trip", async (t) => {
  const trip = { ...fact, startDate: "2027-06-12", endDate: "2027-06-10", timetable: [] };
  t.mock.method(globalThis, "fetch", async () => Response.json(trip));
  const storage = memoryStorage();
  const saved = saveOfflineTrip(storage, fact, updatedAt);
  await assert.rejects(async () => {
    saveOfflineTrip(storage, await fetchOfflineTrip("", fact.slug, fact.year), updatedAt);
  }, /Unexpected trip download/);
  assert.deepEqual(readOfflineTrip(storage, fact.slug, fact.year), saved);

  // Also hide contradictory records cached by older builds of the web app.
  storage.setItem(
    offlineTripKey(trip.slug, trip.year),
    JSON.stringify({ trip, savedAt: updatedAt }),
  );
  assert.deepEqual(listOfflineTrips(storage), []);
});
