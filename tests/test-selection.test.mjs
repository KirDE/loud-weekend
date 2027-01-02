import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import { databaseTestFiles } from "../scripts/run-database-tests.mjs";
import { suiteFiles } from "../scripts/run-test-suite.mjs";

test("the Quality workflow runs every Node test file", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const workflow = readFileSync(".github/workflows/quality.yml", "utf8");
  const commands = [workflow.replace(/^\s*#.*$/gm, "")];
  // The list grows while npm scripts lead to other npm scripts.
  for (const command of commands)
    for (const [, name] of command.matchAll(/npm run ([\w:-]+)/g)) commands.push(scripts[name]);

  const text = commands.join("\n");
  const selected = new Set(globSync(text.match(/tests\/[^\s"']+\.test\.[^\s"']+/g)));
  for (const [, suite] of text.matchAll(/run-test-suite\.mjs ([\w:-]+)/g))
    for (const file of suiteFiles(suite)) selected.add(file);
  if (text.includes("scripts/run-database-tests.mjs"))
    for (const file of databaseTestFiles()) selected.add(file);
  const skipped = globSync("tests/**/*.test.*").filter((file) => !selected.has(file));
  assert.deepEqual(skipped, [], "name their suite in the first line, see docs/code-quality.md");
});
