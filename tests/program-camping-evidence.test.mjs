import test from "node:test";
import assert from "node:assert/strict";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

test("a camping program needs a separate exact-edition confirmation of the whole observation", () => {
  const document = {
    stepId: "entry",
    format: "html",
    observedAt: "2027-01-01T10:00:00.000Z",
    url: "https://example.test/guide/",
    body: "<p>Open from 6 July 2027</p>",
  };
  const authority = {
    festivalSlug: "fixture",
    sourceUrl: document.url,
    editionYear: 2027,
    allowedFields: ["camping"],
    evidenceAuthority: {
      camping: {
        sha256: "1".repeat(64),
        editionId: "edition",
        organizerHost: "example.test",
        countryCode: "DE",
        city: "Town",
      },
    },
  };
  const baseline = {
    version: 5,
    editionId: "edition",
    city: "Town",
    year: 2027,
    endDate: "2027-07-10",
  };
  const arrival = { field: "arrival", earliestDate: "2027-07-06" };
  const value = { status: "parsed", facts: [arrival] };
  const report = { ...value, editionYear: 2027 };
  const verify = (changes = {}) =>
    verifyProgramCandidateEvidence(
      { candidate: changes.value ?? value },
      [{ ...document, ...changes.document }, changes.child].filter(Boolean),
      { ...authority, ...changes.authority },
      { ...baseline, ...changes.baseline },
      undefined,
      { status: "parsed", value: changes.report ?? report },
    );
  const accepted = verify();
  assert.equal(accepted.status, "verified");
  assert.deepEqual(accepted.candidate.camping.facts, [arrival]);
  assert.equal(accepted.candidate.camping.checkedOn, "2027-01-01");
  assert.equal(accepted.verifiedEvidence[0].contentHash, sha256Text(document.body));
  for (const change of [
    { report: { status: "withheld" } },
    { value: { status: "withheld" } },
    { value: { ...value, checkedOn: "2027-02-01" } },
    { report: { ...report, editionYear: 2026 } },
    { report: { ...report, facts: [{ ...arrival, earliestDate: "2027-07-05" }] } },
    { baseline: { editionId: "other" } },
    { baseline: { year: 2028 } },
    { baseline: { city: "Other" } },
    { baseline: { endDate: "2027-07-05" } },
    { authority: { allowedFields: ["camping", "ticketsUrl"] } },
    { document: { url: "https://foreign.test/guide/" } },
    { document: { format: "text" } },
    { document: { body: " " } },
    { child: document },
    ...[[arrival, arrival], [{ ...arrival, earliestDate: "2026-07-06" }], []].map((facts) => ({
      value: { ...value, facts },
      report: { ...report, facts },
    })),
  ])
    assert.equal(verify(change).status, "blocked", JSON.stringify(change));
});
