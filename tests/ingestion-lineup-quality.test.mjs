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
    "12 Days 4 Hours",
    "Countdown 12 days",
    "12 days until the festival",
    "Day 2",
    "4 July",
    "Agosto 2027",
    "Fri 18 Sep",
    "Fri 18-20 Sep",
    "Friday 18th of July",
    "Friday the 18th of September",
    "Friday, September 18",
    "Sat, Jul 4",
    "Friday 6pm",
    "Sat 22h",
    "Friday: Tora Vale",
    "Friday 18: Tora Vale",
    "Friday 18, Tora Vale",
    "[Sat] Tora Vale",
    "Tora Vale (Sat)",
    "Tora Vale (Sat.)",
    "Tora Vale (Fri 18)",
    "Tora Vale - Sunday",
    "Tora Vale - Fri 18",
    "Friday & Saturday",
    "Friday 18 & Saturday 19",
    "Friday Line-up",
    "Main Stage",
    "Stage 2",
  ])
    assert.match(validateGenericLineup([text]).warnings[0], /schedule\/date\/stage/);
  const long = validateGenericLineup(["Band ".repeat(30)]);
  assert.deepEqual(long.names, []);
  assert.match(long.warnings[0], /Ambiguous long lineup/);
});

test("band names that contain day, month, time or stage words are kept", () => {
  const names = [
    "Three Days Grace",
    "A Day to Remember",
    "Any Given Day",
    "Days of the New",
    "Seven Hours After Violet",
    "30 Seconds to Mars",
    "5 Seconds of Summer",
    "Sam Fender",
    "Mar de Grises",
    "Empire of the Sun",
    "Sun-El Musician",
    "Friday Pilots Club",
    "John 5 & The Creatures feat. Wednesday 13",
    "July Talk",
    "Stage Dolls",
    "Stagecoach",
  ];
  assert.deepEqual(validateGenericLineup(names), { names, warnings: [] });
});

test("one bare weekday label is a band while several are day headings", () => {
  for (const name of ["Thursday", "Sun", "Wednesday 13"])
    assert.deepEqual(validateGenericLineup(["Tora Vale", name]), {
      names: ["Tora Vale", name],
      warnings: [],
    });
  for (const headings of [
    ["Friday", "Saturday"],
    ["Fri. 18", "Sat. 19"],
  ]) {
    const result = validateGenericLineup([headings[0], "Tora Vale", headings[1]]);
    assert.deepEqual(result.names, ["Tora Vale"]);
    assert.equal(result.warnings.length, 2);
    for (const warning of result.warnings) assert.match(warning, /schedule\/date\/stage/);
  }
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
