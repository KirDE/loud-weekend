import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { agentAuthorized, fingerprint } from "../lib/ingestion/agent-contract.ts";
test("separate bearer authorization fails closed and compares complete values", () => {
  const secret = "s".repeat(64),
    request = (value) =>
      new Request("https://example.test/", {
        headers: { authorization: value },
      });
  assert.equal(agentAuthorized(request("Bearer " + secret), secret), true);
  for (const value of [
    "Basic " + secret,
    "Bearer " + secret + "x",
    "Bearer " + "a".repeat(64),
    "Bearer ",
  ])
    assert.equal(agentAuthorized(request(value), secret), false);
  assert.equal(agentAuthorized(request("Bearer " + secret), ""), false);
});
test("semantic fingerprints sort keys, preserve billing order and include timestamps", () => {
  assert.equal(fingerprint({ a: 1, b: 2 }), fingerprint({ b: 2, a: 1 }));
  assert.notEqual(fingerprint(["A", "B"]), fingerprint(["B", "A"]));
  assert.notEqual(fingerprint(new Date(0)), fingerprint(new Date(1000)));
});
test("fingerprints do not depend on the language of the machine", () => {
  // Czech sorts "ch" after "h". The language is fixed when Node starts, so use a new process.
  const module = new URL("../lib/ingestion/agent-contract.ts", import.meta.url).href;
  const script = `import { fingerprint } from ${JSON.stringify(module)};
    process.stdout.write(fingerprint({ date: 1, checkedAt: 2 }));`;
  const expected = createHash("sha256").update('{"checkedAt":2,"date":1}').digest("hex");
  for (const LC_ALL of ["en_US.UTF-8", "cs_CZ.UTF-8"])
    assert.equal(
      execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL },
      }),
      expected,
      LC_ALL,
    );
});
