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
    "tests/orders.e2e.test.ts": "// test-suite: integration\n",
    "tests/integration/routes.test.mjs": "// test-suite: runtime, integration\n",
    "tests/bands.e2e.test.mjs": "// test-suite: integration\n",
    "tests/other.e2e.test.ts": "// test-suite: runtime\n",
    "tests/late.e2e.test.ts": "\n// test-suite: integration\n",
    "tests/helper.mjs": "// test-suite: integration\n",
  });
  assert.deepEqual(
    suiteFiles("integration", directory),
    [
      "tests/bands.e2e.test.mjs",
      "tests/integration/routes.test.mjs",
      "tests/orders.e2e.test.ts",
    ].map(path.normalize),
  );
});

test("an unknown suite, an unknown marker and a suite without files are errors", (t) => {
  const directory = project(t, { "tests/bands.e2e.test.ts": "// test-suite: integration\n" });
  assert.throws(() => suiteFiles("catalogue", directory), /The command .* unknown .* "catalogue"/);
  assert.throws(() => suiteFiles("runtime", directory), /No test file names .* "runtime"/);
  writeFileSync(path.join(directory, "tests/typo.e2e.test.ts"), "// test-suite: integratoin\n");
  assert.throws(() => suiteFiles("integration", directory), /typo\.e2e.* unknown .* "integratoin"/);
});

test("the command runs the suite with its options and fails when a test fails", (t) => {
  const directory = project(t, {
    "tests/integration/a.test.mjs": "// test-suite: integration\n",
    "tests/integration/b.test.mjs": "// test-suite: integration\nthrow new Error('broken');\n",
  });
  const run = (suite) =>
    spawnSync(process.execPath, [script, suite], {
      cwd: directory,
      encoding: "utf8",
      // With this variable, Node runs no files in a test run inside another one.
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
  const failed = run("integration");
  assert.match(
    failed.stdout,
    /^> node --test-concurrency=1 --test \S+a\.test\.mjs \S+b\.test\.mjs$/m,
  );
  assert.match(failed.stdout, /pass 1\n.*fail 1\n/);
  assert.equal(failed.status, 1);
  writeFileSync(
    path.join(directory, "tests/integration/b.test.mjs"),
    "// test-suite: integration\n",
  );
  assert.equal(run("integration").status, 0);
  assert.equal(run("runtime").status, 1);
});

test("each suite has files, and several database files run one at a time", () => {
  for (const [suite, options] of Object.entries(suites)) {
    const database = suiteFiles(suite).filter((file) => /\.e2e\.|integration/.test(file));
    if (database.length > 1) assert.ok(options.includes("--test-concurrency=1"), suite);
  }
});
