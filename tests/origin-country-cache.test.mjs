import assert from "node:assert/strict";
import test from "node:test";
import { readOriginCountries } from "../lib/origin-gazetteer.ts";

test("country metadata coalesces cold callers, reuses warm snapshots and refreshes after one minute", async () => {
  let clock = 0;
  let reads = 0;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const client = {
    geographicOrigin: {
      groupBy: async () => {
        reads++;
        await held;
        return reads === 1
          ? [{ countryCode: "DE" }]
          : [{ countryCode: "AX" }, { countryCode: "DE" }];
      },
    },
  };
  const cold = Array.from({ length: 10 }, () => readOriginCountries(client, () => clock));
  assert.equal(reads, 1, "concurrent panel openings must share one database read");
  release();
  for (const countries of await Promise.all(cold)) assert.deepEqual(countries, ["DE"]);
  clock = 59_999;
  assert.deepEqual(await readOriginCountries(client, () => clock), ["DE"]);
  assert.equal(reads, 1, "warm requests must not re-scan the gazetteer");
  clock = 60_000;
  assert.deepEqual(await readOriginCountries(client, () => clock), ["AX", "DE"]);
  assert.equal(reads, 2, "newly imported countries become visible after the bounded lifetime");
});

test("failed country metadata reads are retryable and never cached as an empty index", async () => {
  let reads = 0;
  const client = {
    geographicOrigin: {
      groupBy: async () => {
        if (++reads === 1) throw new Error("fixture database unavailable");
        return [{ countryCode: "AX" }];
      },
    },
  };
  await assert.rejects(readOriginCountries(client), /fixture database unavailable/);
  assert.deepEqual(await readOriginCountries(client), ["AX"]);
  assert.deepEqual(await readOriginCountries(client), ["AX"]);
  assert.equal(reads, 2);
});

test("country metadata snapshots are isolated by database client and cache a genuinely empty index", async () => {
  let emptyReads = 0;
  const empty = {
    geographicOrigin: {
      groupBy: async () => {
        emptyReads++;
        return [];
      },
    },
  };
  const populated = { geographicOrigin: { groupBy: async () => [{ countryCode: "DE" }] } };
  assert.deepEqual(await readOriginCountries(empty), []);
  assert.deepEqual(await readOriginCountries(populated), ["DE"]);
  assert.deepEqual(await readOriginCountries(empty), []);
  assert.equal(emptyReads, 1);
});
