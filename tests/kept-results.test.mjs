import assert from "node:assert/strict";
import test from "node:test";
import { clearKeptResults, readKeptResults } from "../components/useKeptResults.ts";

const festivals = ["one", "two", "three", "four"].map((slug) => ({ slug }));
const read = (value) => readKeptResults(JSON.stringify(value), festivals);

test("a kept comparison holds at most three different festivals of the catalogue", () => {
  assert.deepEqual(read({ selected: ["two", "gone", "one", "two", 1, null] }).selected, [
    "one",
    "two",
  ]);
  assert.equal(read({ selected: ["four", "three", "two", "one"] }).selected.length, 3);
});

test("a kept list needs its filters and a usable number of cards", () => {
  const expanded = { filters: "{}", limit: 96 };
  assert.deepEqual(read({ selected: [], expanded }), { selected: [], expanded });
  for (const invalid of [
    null,
    96,
    { limit: 96 },
    { filters: "{}" },
    { filters: "{}", limit: "96" },
    { filters: "{}", limit: 1.5 },
    { filters: "{}", limit: -1 },
  ])
    assert.equal(read({ expanded: invalid }).expanded, undefined);
});

test("missing or damaged text counts as nothing kept", () => {
  for (const text of [null, "", "{", "null", "5", "[]", '{"selected":"one"}'])
    assert.deepEqual(readKeptResults(text, festivals), { selected: [], expanded: undefined });
});

test("clearing removes the kept results of every page and nothing else", (t) => {
  t.after(() => sessionStorage.clear());
  for (const key of ["loud-weekend-results:/", "loud-weekend-results:/countries/de/", "other"])
    sessionStorage.setItem(key, "{}");
  clearKeptResults();
  assert.deepEqual(Object.keys(sessionStorage), ["other"]);
});

test("clearing does not fail when the browser blocks session storage", (t) => {
  t.mock.getter(globalThis, "sessionStorage", () => {
    throw new DOMException("Blocked", "SecurityError");
  });
  assert.doesNotThrow(clearKeptResults);
});
