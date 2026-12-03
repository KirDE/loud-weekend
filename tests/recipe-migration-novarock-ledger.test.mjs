import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNovarockDiagnosticLedger } from "../lib/ingestion/recipe-migration-ledger.ts";
import { reportNovarockMigrationCase } from "../lib/ingestion/recipe-migration-novarock-report.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { decisionFixture, tickets } from "./support/novarock-migration-fixture.mjs";

const revisions = { legacy: "a".repeat(40), recipe: "b".repeat(40) };
const { sourceId, editionId } = decisionFixture();
const binding = { sourceId, editionId, lane: "novarockTwoDocument" };

async function pin(input) {
  const report = await reportNovarockMigrationCase(input, revisions);
  const { inputDigest, baselineDigest } = report.comparison.context.legacy;
  return { input, inputDigest, baselineDigest, report };
}

test("Nova Rock ledger pins the changed, unchanged and required HTTP failure fixtures", async () => {
  const failed = decisionFixture();
  const ticket = { ...failed.responses[1], status: 503, body: "", expectedSha256: sha256Text("") };
  const existing = decisionFixture({ added: true });
  const fixtures = {
    changed: await pin(decisionFixture()),
    unchanged: await pin({
      ...existing,
      baseline: { ...existing.baseline, ticketStatus: "available", ticketsUrl: tickets },
    }),
    failure: await pin({ ...failed, responses: [failed.responses[0], ticket] }),
  };
  const ledger = await buildNovarockDiagnosticLedger(binding, revisions, fixtures);
  assert.deepEqual(ledger, JSON.parse(JSON.stringify(ledger)));
  assert.equal(ledger.status, "blocked");
  assert.deepEqual(
    ledger.cases.map(({ blocker }) => blocker),
    Array(3).fill("unresolvedDifference"),
  );
  assert.deepEqual(ledger.cases[0].report.decisions.ticket.recipeChanges, []);
  assert.equal(ledger.cases[1].report.decisions.billing.lineupPlan.status, "additions");
  assert.equal(ledger.cases[2].report.decisions.ticket.outcome, "matchingHttpFailure");
  assert.deepEqual(
    ledger.cases[2].report.responseReceipts.map(({ status }) => status),
    [200, 503],
  );
  assert.ok(
    ledger.cases.every(({ report }) => report.responseReceipts.every((r) => !("body" in r))),
  );
  assert.equal(ledger.cases[1].report.effects, null);
  const changed = fixtures.changed;
  const approvedOnlyForThisTest = changed.report.comparison.differences.map(({ differenceId }) => ({
    category: "verifiedCorrection",
    differenceId,
    evidenceRef: "fixture-proof",
    approvalRef: "fixture-approval",
  }));
  const withDispositions = await buildNovarockDiagnosticLedger(binding, revisions, {
    changed: { ...changed, dispositions: approvedOnlyForThisTest },
  });
  assert.equal(withDispositions.cases[1].report.comparison.status, "approvedDifferences");
  assert.equal(withDispositions.cases[1].blocker, "fixtureNotAdmissionEvidence");
  const revised = await buildNovarockDiagnosticLedger(
    binding,
    { ...revisions, recipe: "c".repeat(40) },
    {
      changed: { ...changed, dispositions: approvedOnlyForThisTest },
    },
  );
  assert.equal(revised.cases[1].blocker, "unresolvedDifference");
});

test("ledger rejects response and baseline drift and effects from a different scope", async () => {
  const fixture = await pin(decisionFixture());
  const { input } = fixture;
  const body = input.responses[1].body + "\n";
  const changedTicket = { ...input.responses[1], body, expectedSha256: sha256Text(body) };
  const results = await buildNovarockDiagnosticLedger(binding, revisions, {
    unchanged: {
      ...fixture,
      input: { ...input, baseline: { ...input.baseline, ticketStatus: "sold_out" } },
    },
    changed: { ...fixture, input: { ...input, responses: [input.responses[0], changedTicket] } },
    failure: fixture,
  });
  assert.deepEqual(
    results.cases.map(({ blocker }) => blocker),
    ["fixturePinMismatch", "fixturePinMismatch", "unexpectedFixtureDecision"],
  );
  const staleEffects = await reportNovarockMigrationCase(input, revisions, {
    effects: { scopeSha256: "f".repeat(64), legacy: {}, recipe: {} },
  });
  assert.equal(staleEffects.effects, null);
  assert.ok(staleEffects.evidenceGaps.includes("effectReceiptScopeMismatch"));
});
