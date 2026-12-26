import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("host workers and settings write only below the directories the installer gives them", async () => {
  const files = execFileSync(
    "git",
    ["ls-files", "scripts", "lib", ".github/workflows/deploy.yml"],
    {
      encoding: "utf8",
    },
  );
  const found = [];
  for (const file of files.trim().split("\n")) {
    // systemd only reads an environment file or a credential, and it does so as root.
    const source = (await readFile(file, "utf8")).replaceAll(
      /^(?:EnvironmentFile|LoadCredential)=.*$/gm,
      "",
    );
    for (const [, entry] of source.matchAll(/\/opt\/festival-radar\/shared\/([^/"'`\s}]+)/g))
      found.push([file, entry]);
  }
  assert.ok(found.length >= 6, "The writers still name their absolute paths");
  const allowed = new Set(["analytics", "collection-jobs", "ingestion", "public-health"]);
  assert.deepEqual(
    found.filter(([, entry]) => !allowed.has(entry)),
    [],
  );
});
