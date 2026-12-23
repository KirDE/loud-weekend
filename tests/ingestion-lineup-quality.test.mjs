import assert from "node:assert/strict";
import { test } from "node:test";
import { validateGenericLineup } from "../lib/ingestion/lineup-quality.ts";

test("navigation, dates, stages and countdowns are never artist names", () => {
  for (const label of ["Artists,", "Artyści", ""])
    assert.match(validateGenericLineup([label]).warnings[0], /navigation label/);
  for (const text of [
    "LINEUP 1 - 4 JULIO 2026",
    "Mer 26 Août 22:00 / Grande Scène",
    "12 DAYS LEFT",
  ])
    assert.match(validateGenericLineup([text]).warnings[0], /schedule\/date\/stage/);
  const long = validateGenericLineup(["Band ".repeat(30)]);
  assert.deepEqual(long.names, []);
  assert.match(long.warnings[0], /Ambiguous long lineup/);
});

test("a trailing performance day is removed from the artist name", () => {
  assert.deepEqual(
    validateGenericLineup([
      "Queens of the Stone Age — Vendredi 4 Juillet 2027",
      "Ben Harper & The Innocent Criminals dimanche 5 juillet",
    ]),
    { names: ["Queens of the Stone Age", "Ben Harper & The Innocent Criminals"], warnings: [] },
  );
});

test("competing spellings stay for review while case and encoding variants are one name", () => {
  for (const names of [
    ["Tora Vale", "Tóra Vale"],
    ["Tóra Vale", "Tora Vale"],
  ]) {
    const result = validateGenericLineup(names);
    assert.deepEqual(result.names, names);
    assert.match(result.warnings[0], /Ambiguous lineup spellings/);
  }
  assert.deepEqual(validateGenericLineup(["Tóra Vale", "TÓRA VALE", "To\u0301ra Vale"]), {
    names: ["Tóra Vale"],
    warnings: [],
  });
});
