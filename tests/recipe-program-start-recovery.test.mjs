import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { test } from "node:test";
import { runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";

const input = {
  editionYear: 2027,
  documents: [
    {
      stepId: "main",
      url: "https://festival.example.test/edition/",
      format: "html",
      observedAt: "2026-12-09T14:00:00.000Z",
      body: "<article>Opening act</article>",
    },
  ],
};

test("parser runs recover after the esbuild helper dies during its first build", async (t) => {
  // esbuild starts its helper through this object. The parser worker keeps its own spawn import.
  const { spawn } = childProcess;
  let helpers = 0;
  t.mock.method(childProcess, "spawn", (...args) => {
    const helper = spawn(...args);
    if (++helpers === 1) helper.kill("SIGKILL");
    return helper;
  });
  const run = () =>
    runRecipeProgram(
      'function parse({documents:[d]}) { return {act: cheerio.load(d.body)("article").text()}; }',
      input,
    );
  const failed = { status: "failed", reason: "executionFailed" };
  const parsed = { status: "parsed", value: { act: "Opening act" } };

  assert.deepEqual(await Promise.all([run(), run()]), [failed, failed]);
  assert.equal(helpers, 1);
  assert.deepEqual(await run(), parsed);
  assert.deepEqual(await run(), parsed);
  assert.equal(helpers, 2, "a successful build is kept");
});
