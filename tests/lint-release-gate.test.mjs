import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

test("every Quality job must succeed for the aggregate release check to pass", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/quality.yml", import.meta.url),
    "utf8",
  );
  const jobs = {
    lint: "LINT_RESULT",
    core: "CORE_RESULT",
    "fixture-tests": "FIXTURE_RESULT",
    "integration-tests": "INTEGRATION_RESULT",
    "site-tests": "SITE_RESULT",
    "release-tests": "RELEASE_RESULT",
    "browser-tests": "BROWSER_RESULT",
  };
  const aggregate = workflow.slice(workflow.indexOf("  test-and-build:"));
  assert.match(aggregate, /if: \$\{\{ always\(\) \}\}/);
  const dependencies = aggregate.match(/needs: \[([^\]]+)\]/)?.[1].split(", ");
  assert.deepEqual(dependencies?.sort(), Object.keys(jobs).sort());
  for (const [job, variable] of Object.entries(jobs)) {
    assert.ok(aggregate.includes(`${variable}: \${{ needs.${job}.result }}`));
  }

  const commands = aggregate.match(/run: \|\n([\s\S]*)$/)?.[1];
  assert.ok(commands, "the actual aggregate job commands must be present");
  const variables = Object.values(jobs);
  const success = Object.fromEntries(variables.map((variable) => [variable, "success"]));
  assert.equal(spawnSync("bash", ["-e", "-c", commands], { env: success }).status, 0);
  for (const variable of variables) {
    for (const status of ["failure", "cancelled", "skipped", undefined]) {
      const env = { ...success };
      if (status === undefined) delete env[variable];
      else env[variable] = status;
      const result = spawnSync("bash", ["-e", "-c", commands], { env });
      assert.equal(result.status, 1, `${variable}=${status ?? "absent"}`);
    }
  }
});
