import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const slashes = (file) => file.replaceAll("\\", "/");
const { scripts } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const project = scripts.typecheck.match(/(?:-p|--project) (\S+)/)?.[1] ?? "tsconfig.json";

function tsc(...args) {
  const bin = path.join(root, "node_modules/typescript/bin/tsc");
  return spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: "utf8" });
}

test("the typecheck reports a script that imports a name its module does not export", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "script-typecheck-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const from = (file) => JSON.stringify(slashes(path.join(root, file)));
  writeFileSync(
    path.join(directory, "operator.mjs"),
    `import { importLineupDays, renamedImport } from ${from("lib/catalog/lineup-days-import.ts")};
import { sendImportEvent, renamedSend } from ${from("lib/ingestion/import-event-transport.mjs")};
console.log(importLineupDays, renamedImport, sendImportEvent, renamedSend);
`,
  );
  const config = path.join(directory, "tsconfig.json");
  writeFileSync(
    config,
    JSON.stringify({
      extends: slashes(path.join(root, project)),
      compilerOptions: { incremental: false },
      include: ["*.mjs"],
      exclude: [],
    }),
  );

  const { status, stdout } = tsc("-p", config, "--pretty", "false");
  assert.notEqual(status, 0);
  assert.deepEqual(
    [...stdout.matchAll(/^.*operator\.mjs.* has no exported member '(\w+)'/gm)].map(
      ([, name]) => name,
    ),
    ["renamedImport", "renamedSend"],
    stdout,
  );
});

test("a script is checked unless it is on the list in the script project", () => {
  const { files, exclude } = JSON.parse(tsc("-p", project, "--showConfig").stdout);
  const all = globSync("{scripts,lib}/**/*.{js,cjs,mjs}", { cwd: root }).map(slashes);
  const checked = files.map((file) => path.posix.normalize(file));
  assert.deepEqual([...checked, ...exclude].sort(), all.sort());
});
