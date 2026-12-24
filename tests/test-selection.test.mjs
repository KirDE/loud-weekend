import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";

test("the Quality workflow runs every Node test file", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const workflow = readFileSync(".github/workflows/quality.yml", "utf8");
  const commands = [workflow.replace(/^\s*#.*$/gm, "")];
  // The list grows while npm scripts lead to other npm scripts.
  for (const command of commands)
    for (const [, name] of command.matchAll(/npm run ([\w:-]+)/g)) commands.push(scripts[name]);

  const selected = new Set(globSync(commands.join("\n").match(/tests\/[^\s"']+\.test\.[^\s"']+/g)));
  const skipped = globSync("tests/**/*.test.*").filter((file) => !selected.has(file));
  assert.deepEqual(skipped, [], "add these files to a command in .github/workflows/quality.yml");
});
