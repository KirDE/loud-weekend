import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { suiteFiles, suites } from "../scripts/run-test-suite.mjs";

const script = path.resolve(import.meta.dirname, "../scripts/run-test-suite.mjs");

function project(t, files) {
  const directory = mkdtempSync(path.join(tmpdir(), "test-suites-"));
  t.after(() => rmSync(directory, { recursive: true }));
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), source);
  }
  return directory;
}

test("a suite contains the files that name it in the first line, sorted by path", (t) => {
  const directory = project(t, {
    "tests/orders.e2e.test.ts": "// test-suite: ingestion-review-queue\n",
    "tests/queue/routes.test.mjs": "// test-suite: runtime, ingestion-review-queue\n",
    "tests/bands.e2e.test.mjs": "// test-suite: ingestion-review-queue\n",
    "tests/other.e2e.test.ts": "// test-suite: runtime\n",
    "tests/late.e2e.test.ts": "\n// test-suite: ingestion-review-queue\n",
    "tests/helper.mjs": "// test-suite: ingestion-review-queue\n",
  });
  assert.deepEqual(
    suiteFiles("ingestion-review-queue", directory),
    ["tests/bands.e2e.test.mjs", "tests/orders.e2e.test.ts", "tests/queue/routes.test.mjs"].map(
      path.normalize,
    ),
  );
});

test("an unknown suite, an unknown marker and a suite without files are errors", (t) => {
  const directory = project(t, {
    "tests/bands.e2e.test.ts": "// test-suite: ingestion-review-queue\n",
  });
  assert.throws(() => suiteFiles("catalogue", directory), /The command .* unknown .* "catalogue"/);
  assert.throws(() => suiteFiles("runtime", directory), /No test file names .* "runtime"/);
  writeFileSync(path.join(directory, "tests/typo.e2e.test.ts"), "// test-suite: ingestion-queue\n");
  assert.throws(
    () => suiteFiles("ingestion-review-queue", directory),
    /typo\.e2e.* unknown .* "ingestion-queue"/,
  );
});

test("the command runs the suite with its options and fails when a test fails", (t) => {
  const directory = project(t, {
    "tests/queue/a.test.mjs": "// test-suite: ingestion-review-queue\n",
    "tests/queue/b.test.mjs": "// test-suite: ingestion-review-queue\nthrow new Error('broken');\n",
  });
  const run = (suite) =>
    spawnSync(process.execPath, [script, suite], {
      cwd: directory,
      encoding: "utf8",
      // With this variable, Node runs no files in a test run inside another one.
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
  const failed = run("ingestion-review-queue");
  assert.match(failed.stdout, /^> node --test \S+a\.test\.mjs \S+b\.test\.mjs$/m);
  assert.match(failed.stdout, /pass 1\n.*fail 1\n/);
  assert.equal(failed.status, 1);
  writeFileSync(
    path.join(directory, "tests/queue/b.test.mjs"),
    "// test-suite: ingestion-review-queue\n",
  );
  assert.equal(run("ingestion-review-queue").status, 0);
  assert.equal(run("runtime").status, 1);
});

test("each suite has files, and the database tests belong to none", () => {
  for (const suite of Object.keys(suites))
    assert.deepEqual(
      suiteFiles(suite).filter((file) => file.includes(".e2e.")),
      [],
      suite,
    );
});
