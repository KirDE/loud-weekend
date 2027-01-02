import assert from "node:assert/strict";
import test from "node:test";
import { storedRows } from "./support/stored-rows.mjs";
import { readApprovedEditionLifecyclesInSnapshot } from "../lib/ingestion/edition-lifecycle-proposal-store.ts";

test("a large catalogue without lifecycle observations needs one snapshot query", async () => {
  let reads = 0;
  const EditionLifecycleProposalSnapshot = () => {
    reads += 1;
    return [];
  };
  const result = await readApprovedEditionLifecyclesInSnapshot(
    storedRows({ EditionLifecycleProposalSnapshot }),
    Array.from({ length: 550 }, (_, index) => `fixture-${index}`),
  );
  assert.equal(result.size, 0);
  assert.equal(reads, 1);
});

test("an empty catalogue cannot accidentally issue an unbounded lifecycle read", async () => {
  const EditionLifecycleProposalSnapshot = () => assert.fail("Empty input must not query");
  const result = await readApprovedEditionLifecyclesInSnapshot(
    storedRows({ EditionLifecycleProposalSnapshot }),
    [],
  );
  assert.equal(result.size, 0);
});

test("invalid latest lifecycle evidence fails before an older approved fallback is read", async () => {
  let reads = 0;
  // The first read finds the time of the latest observation, the second the observation itself.
  const EditionLifecycleProposalSnapshot = () => {
    reads += 1;
    assert.ok(reads <= 2, "Corrupt latest proof must not reach approved fallback");
    return [
      { editionId: "fixture", observedAt: new Date(), edition: {}, decision: null, proposal: null },
    ];
  };
  await assert.rejects(
    readApprovedEditionLifecyclesInSnapshot(storedRows({ EditionLifecycleProposalSnapshot }), [
      "fixture",
    ]),
  );
  assert.equal(reads, 2);
});
