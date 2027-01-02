import assert from "node:assert/strict";
import test from "node:test";
import { MAX_RECIPE_PROGRAM_OUTPUT_BYTES } from "../lib/ingestion/recipe-program/runner.ts";
import { runPrograms } from "./support/run-programs.mjs";

const document = (stepId, format, body) => ({
  stepId,
  url: `https://festival.example.test/${stepId}/`,
  format,
  observedAt: "2026-12-09T14:00:00.000Z",
  body,
});
const page = document(
  "entry",
  "html",
  "<ul><li>Sleep\u0000</li><li>Mot\u00f6rhead \ud83e\udd18</li></ul>",
);
const feed = document("feed", "json", '{"days":[{"on":"2027-07-29"}]}');
/** Different kinds of programs: a page, a page with a feed, the clock, and the ways to fail. */
const programs = {
  page: `globalThis.parse = ({ documents: [page] }) => {
    const $ = cheerio.load(page.body);
    return { acts: $("li").toArray().map((item) => $(item).text()) };
  }`,
  feed: `globalThis.parse = ({ editionYear, documents }) => {
    const { days } = JSON.parse(documents[1].body);
    return { editionYear, days, host: new URL(documents[1].url).hostname };
  }`,
  clock: `globalThis.parse = () => ({
    now: [Date.now(), new Date().toISOString(), new Date(2027, 0).getUTCFullYear()],
    random: typeof Math.random, host: typeof process, runs: (Array.prototype.runs = ([].runs ?? 0) + 1),
  })`,
  throws: "globalThis.parse = () => { throw new Error('no line-up'); }",
  syntax: "globalThis.parse = (",
  nothing: "const unused = 1;",
  undefinedField: "globalThis.parse = () => ({ city: undefined });",
  tooLarge: `globalThis.parse = () => ({ text: "x".repeat(${MAX_RECIPE_PROGRAM_OUTPUT_BYTES}) })`,
};
const input = { editionYear: 2027, documents: [page, feed] };
const runAll = () => runPrograms(Object.values(programs), input);

test("database tests get the results of the real sandbox without its process", async () => {
  const real = await runAll();
  assert.deepEqual(
    real.map(({ status, reason }) => reason ?? status),
    [
      "parsed",
      "parsed",
      "parsed",
      "executionFailed",
      "invalidProgram",
      "invalidProgram",
      "invalidOutput",
      "outputTooLarge",
    ],
  );
  await import("./support/in-process-recipe-sandbox.mjs");
  assert.deepEqual(await runAll(), real);
  assert.deepEqual(await runAll(), real, "no program sees the run before it");
});
