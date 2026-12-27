import test from "node:test";
import assert from "node:assert/strict";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { programReviewPolicy } from "../lib/ingestion/recipes/program-candidate-plan.ts";

const document = {
  stepId: "entry",
  format: "html",
  observedAt: "2027-01-01T10:00:00.000Z",
  url: "https://example.test/getting-here/",
  body: "<p>Shuttles 2027 run from the central station.</p>",
};
const scope = {
  sha256: "1".repeat(64),
  editionId: "edition",
  organizerHost: "example.test",
  countryCode: "DE",
  city: "Town",
};
const authority = {
  festivalSlug: "fixture",
  sourceUrl: document.url,
  editionYear: 2027,
  allowedFields: ["arrival"],
  evidenceAuthority: { arrival: scope },
};
const baseline = {
  version: 5,
  editionId: "edition",
  city: "Town",
  year: 2027,
  endDate: "2027-07-10",
};
const shuttle = {
  kind: "railShuttle",
  description: {
    en: "Shuttles run from the central station.",
    de: "Shuttles fahren ab dem Hauptbahnhof.",
    ru: "Шаттлы отправляются от главного вокзала.",
  },
};
const value = { status: "parsed", facts: [shuttle] };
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

test("an arrival program supplies one confirmed observation of its exact edition", () => {
  const accepted = verify();
  assert.equal(accepted.status, "verified");
  assert.deepEqual(programReviewPolicy(undefined, baseline, accepted.candidate, {}), {
    programReviewOnly: true,
  });
  assert.deepEqual(accepted.candidate.arrival, {
    editionId: "edition",
    festivalSlug: "fixture",
    editionYear: 2027,
    city: "Town",
    countryCode: "DE",
    organizerHost: "example.test",
    sourceUrl: document.url,
    checkedOn: "2027-01-01",
    facts: [shuttle],
  });
  assert.equal(accepted.verifiedEvidence.length, 1);
  assert.equal(accepted.verifiedEvidence[0].field, "arrival");
  assert.equal(accepted.verifiedEvidence[0].contentHash, sha256Text(document.body));
});

test("an arrival program without agreement, edition or its own authority is withheld", () => {
  const reworded = { ...shuttle, description: { ...shuttle.description, de: "Andere Angabe." } };
  const { ru: _missing, ...untranslated } = shuttle.description;
  for (const change of [
    { report: { status: "withheld" } },
    { value: { status: "withheld" } },
    { value: { ...value, checkedOn: "2027-02-01" } },
    { report: { ...report, editionYear: 2026 } },
    { report: { ...report, facts: [reworded] } },
    { baseline: { editionId: "other" } },
    { baseline: { year: 2028 } },
    { baseline: { city: "Other" } },
    { document: { url: "https://foreign.test/getting-here/" } },
    { document: { format: "text" } },
    { child: document },
    { authority: { allowedFields: ["arrival", "ticketsUrl"] } },
    { authority: { allowedFields: ["camping"] } },
    { authority: { evidenceAuthority: { camping: scope } } },
    { authority: { allowedFields: ["camping"], evidenceAuthority: { camping: scope } } },
    { authority: { evidenceAuthority: { arrival: scope, camping: scope } } },
    { authority: { evidenceAuthority: { arrival: { ...scope, organizerHost: "other.test" } } } },
    ...[
      [],
      [shuttle, shuttle],
      [{ ...shuttle, kind: "helicopter" }],
      [{ ...shuttle, description: untranslated }],
      [{ ...shuttle, latitude: 1 }],
    ].map((facts) => ({ value: { ...value, facts }, report: { ...report, facts } })),
  ])
    assert.equal(verify(change).status, "blocked", JSON.stringify(change));
});
