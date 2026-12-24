import assert from "node:assert/strict";
import { subscribe } from "node:diagnostics_channel";
import test from "node:test";
import { runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import "./support/warm-recipe-sandbox.mjs";

const workers = [];
subscribe("child_process", ({ process: child }) => workers.push(child));
const started = () => workers.filter(({ spawnargs }) => spawnargs.at(-1).endsWith("worker.ts"));

const input = {
  editionYear: 2027,
  documents: [
    {
      stepId: "entry",
      url: "https://festival.example.test/edition/",
      format: "html",
      observedAt: "2026-12-09T14:00:00.000Z",
      body: "<article>Opening act</article>",
    },
  ],
};
const count = `function parse() {
  globalThis.runs = (globalThis.runs ?? 0) + 1;
  Array.prototype.runs = (Array.prototype.runs ?? 0) + 1;
  return { runs: [globalThis.runs, [].runs] };
}`;
const fresh = { status: "parsed", value: { runs: [1, 1] } };

test("a warm worker keeps no guest state and ends after a failed run", async () => {
  assert.deepEqual(await runRecipeProgram(count, input), fresh);
  assert.deepEqual(await runRecipeProgram(count, input), fresh);
  assert.equal(started().length, 1);

  const failed = await runRecipeProgram("function parse() { throw new Error(); }", input);
  assert.equal(failed.status, "failed");
  assert.equal(started().length, 1);
  assert.equal(started()[0].signalCode, "SIGKILL");

  assert.deepEqual(await runRecipeProgram(count, input), fresh);
  assert.equal(started().length, 2);
});

test("runs at the same time never share a worker", async () => {
  const before = started().length;
  const results = await Promise.all([1, 2, 3].map(() => runRecipeProgram(count, input)));
  assert.deepEqual(results, [fresh, fresh, fresh]);
  assert.equal(started().length, before + 2);
});
