import test from "node:test";
import assert from "node:assert/strict";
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
