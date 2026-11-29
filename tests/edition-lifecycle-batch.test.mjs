import assert from "node:assert/strict";
import test from "node:test";
import { readApprovedEditionLifecyclesInSnapshot } from "../lib/ingestion/edition-lifecycle-proposal-store.ts";

test("a large catalogue without lifecycle observations needs one bounded snapshot query", async () => {
  const ids = Array.from({ length: 550 }, (_, index) => `fixture-${index}`);
  const calls = [];
  const result = await readApprovedEditionLifecyclesInSnapshot(
    {
      editionLifecycleProposalSnapshot: {
        groupBy: async (query) => {
          calls.push(query);
          return [];
        },
        findMany: async () => assert.fail("No lifecycle rows should be fetched"),
      },
    },
    ids,
  );
  assert.equal(result.size, 0);
  assert.deepEqual(calls, [
    { by: ["editionId"], where: { editionId: { in: ids } }, _max: { observedAt: true } },
  ]);
});

test("an empty catalogue cannot accidentally issue an unbounded lifecycle read", async () => {
  const result = await readApprovedEditionLifecyclesInSnapshot(
    {
      editionLifecycleProposalSnapshot: {
        groupBy: async () => assert.fail("Empty input must not query"),
      },
    },
    [],
  );
  assert.equal(result.size, 0);
});

test("invalid latest lifecycle evidence fails before an older approved fallback is read", async () => {
  let groups = 0;
  await assert.rejects(
    readApprovedEditionLifecyclesInSnapshot(
      {
        editionLifecycleProposalSnapshot: {
          groupBy: async () => {
            assert.equal(++groups, 1, "Corrupt latest proof must not reach approved fallback");
            return [{ editionId: "fixture", _max: { observedAt: new Date() } }];
          },
          findMany: async () => [
            { editionId: "fixture", edition: {}, decision: null, proposal: null },
          ],
        },
      },
      ["fixture"],
    ),
  );
  assert.equal(groups, 1);
});
