import assert from "node:assert/strict";
import { test } from "node:test";
import { compareMigrationProjections } from "../lib/ingestion/recipe-migration-parity.ts";

const legacy = {
  snapshot: {
    sourceId: "source-one",
    editionId: "edition-one",
    editionYear: 2027,
    inputDigest: "a".repeat(64),
    baselineDigest: "b".repeat(64),
  },
  implementation: { adapter: "legacy", revision: "base" },
  extraction: {
    facts: [{ artistId: "act-1", billing: "headliner" }],
    evidence: { valueLocation: "items[0]", editionLocation: "edition", observedYears: [2027] },
    assertionScope: "additive",
    completeness: { lineup: true, organizer: false },
    conflicts: [],
    omissions: ["organizer"],
  },
  decision: {
    changes: [],
    reviewReasons: [],
    publicationEligibility: "no-change",
    proposedDownstreamWork: [],
  },
};

function recipe() {
  const projection = structuredClone(legacy);
  projection.implementation = { revision: "revision-1", adapter: "recipe" };
  return projection;
}

test("adapter changes are technical, and object key ordering does not affect parity", () => {
  const next = recipe();
  next.extraction.completeness = { organizer: false, lineup: true };
  const result = compareMigrationProjections(legacy, next);
  assert.equal(result.implementationChanged, true);
  assert.equal(result.status, "equivalent");
  assert.deepEqual(result.differences, []);
});

test("equal roster lengths cannot hide artist, billing or evidence discrepancies", () => {
  const next = recipe();
  next.extraction.facts = [{ artistId: "act-2", billing: "support" }];
  next.extraction.evidence.observedYears = [2026];
  const result = compareMigrationProjections(legacy, next);
  assert.equal(result.status, "unresolvedDifference");
  assert.deepEqual(
    result.differences.map(({ section, key }) => [section, key]),
    [
      ["extraction", "facts"],
      ["extraction", "evidence"],
    ],
  );
});

test("edition, captured input and alias-baseline changes cannot be waived as equivalent", () => {
  for (const [field, value] of [
    ["editionId", "edition-two"],
    ["editionYear", 2028],
    ["inputDigest", "c".repeat(64)],
    ["baselineDigest", "d".repeat(64)],
  ]) {
    const next = recipe();
    next.snapshot[field] = value;
    assert.equal(compareMigrationProjections(legacy, next).status, "contextMismatch");
  }
});

test("partial collection, snapshot scope, unknown values and decision effects are material", () => {
  const next = recipe();
  Object.assign(next.extraction, {
    assertionScope: "snapshot",
    omissions: [],
    completeness: { lineup: false, organizer: false },
  });
  Object.assign(next.decision, {
    changes: [{ action: "remove", artistId: "act-1" }],
    publicationEligibility: "review-required",
    proposedDownstreamWork: ["playlist-refresh"],
  });
  const report = compareMigrationProjections(legacy, next);
  assert.equal(report.status, "unresolvedDifference");
  assert.equal(
    report.differences.filter((difference) => difference.section === "decision").length,
    3,
  );
  assert.equal(
    report.differences.filter((difference) => difference.section === "extraction").length,
    3,
  );
});

test("correction receipt is limited to the exact difference, revised input and two implementations", () => {
  const next = recipe();
  next.extraction.evidence.observedYears = [2026];
  const { differenceId } = compareMigrationProjections(legacy, next).differences[0];
  const receipt = {
    differenceId,
    category: "verifiedCorrection",
    evidenceRef: "fixture:archived-year",
    approvalRef: "review:42",
  };
  assert.equal(compareMigrationProjections(legacy, next, [receipt]).status, "approvedDifferences");
  assert.equal(
    compareMigrationProjections(legacy, next, [receipt, receipt]).status,
    "unresolvedDifference",
  );
  next.implementation.revision = "revision-2";
  assert.equal(compareMigrationProjections(legacy, next, [receipt]).status, "unresolvedDifference");
});

test("missing field values and malformed digests fail closed", () => {
  const next = recipe();
  next.snapshot.inputDigest = "";
  assert.throws(() => compareMigrationProjections(legacy, next), /pinned parity context/);
  const untyped = recipe();
  delete untyped.extraction.facts;
  assert.throws(() => compareMigrationProjections(legacy, untyped), /Missing parity value/);
});
