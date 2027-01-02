import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createKeptReads } from "../lib/catalog/kept-reads.ts";
import { storedRows } from "./support/stored-rows.mjs";

const catalogue = (version) => storedRows({}, () => [{ version }]);

test("a finished read serves later requests until the catalogue changes", async () => {
  const kept = createKeptReads();
  let reads = 0;
  const read = async () => ({ number: ++reads });
  assert.deepEqual(await kept("home")(catalogue("1"), read), { number: 1 });
  assert.deepEqual(await kept("home")(catalogue("1"), read), { number: 1 });
  assert.deepEqual(await kept("planner")(catalogue("1"), read), { number: 2 });
  assert.deepEqual(await kept("home")(catalogue("2"), read), { number: 3 });
  assert.deepEqual(await kept("home")(catalogue("2"), read), { number: 3 });
});

test("a kept read is replaced after its limit without a change", async () => {
  const kept = createKeptReads(20);
  let reads = 0;
  const read = async () => ({ number: ++reads });
  await kept("home")(catalogue("1"), read);
  await delay(30);
  assert.deepEqual(await kept("home")(catalogue("1"), read), { number: 2 });
});

test("a failed read is not kept and does not bring back the previous one", async () => {
  const kept = createKeptReads();
  await kept("home")(catalogue("1"), async () => ({ name: "before" }));
  const failed = kept("home")(catalogue("2"), async () => {
    throw new Error("database unavailable");
  });
  await assert.rejects(failed, /database unavailable/);
  const next = await kept("home")(catalogue("2"), async () => ({ name: "after" }));
  assert.deepEqual(next, { name: "after" });
});

test("no request can leave something in the result that others receive", async () => {
  const read = async () => ({
    festivals: [{ name: "Synthetic Fest", genres: ["metal", "rock"] }],
    pastAppearances: { "synthetic-act": [{ name: "Synthetic Fest" }] },
  });
  const { festivals, pastAppearances } = await createKeptReads()("home")(catalogue("1"), read);
  assert.throws(() => festivals.push({}), TypeError);
  assert.throws(() => (festivals[0].note = "private"), TypeError);
  assert.throws(() => festivals[0].genres.reverse(), TypeError);
  assert.throws(() => pastAppearances["synthetic-act"].push({}), TypeError);
  assert.throws(() => (pastAppearances["synthetic-act"][0].name = "private"), TypeError);
  // Freezing does not protect the entries of a Map, so a read must not return one.
  const withMap = createKeptReads()("home")(catalogue("1"), async () => ({ acts: new Map() }));
  await assert.rejects(withMap, TypeError);
});
