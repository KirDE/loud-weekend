import assert from "node:assert/strict";
import test from "node:test";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { programSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";

const editionYear = 2027;
const origin = "https://official.example";
const url = origin + "/";
const observedAt = "2026-12-10T00:00:00.000Z";
const body = "<main>2027 — North, East</main>";
const entry = { stepId: "entry", format: "html", url, observedAt, body };
const binding = { origin, entryPath: "/", editionYear, documentPaths: ["/"] };
const evidence = { field: "lineup", sourceUrl: url, observedAt, adapter: "official" };
const candidate = {
  sourceUrl: url,
  fetchedAt: observedAt,
  festivalSlug: "sample",
  schemaVersion: 1,
  observedEditionYears: [editionYear],
  fieldEditionYears: { lineup: [editionYear] },
  artistListMode: "additive",
  lineupScope: "announcement",
  warnings: ["No billing supplied"],
  lineup: ["North", "East"],
  evidence: [evidence, { ...evidence, adapter: "structured" }],
};
const digest = sha256Text(body);
const storedVerification = {
  sha256: digest,
  documentRoles: { startDate: "entry", endDate: "entry", lineup: "entry" },
  completeCandidate: { requiredFields: ["lineup"] },
};
const authority = {
  sourceUrl: url,
  festivalSlug: candidate.festivalSlug,
  editionYear,
  profile: "candidate",
  allowedFields: ["startDate", "endDate", "lineup"],
  evidenceAuthority: { storedVerification },
};
const claim = { field: "lineup", value: candidate.lineup, role: "entry", excerpt: "North, East" };
const report = {
  status: "confirmed",
  editionYear,
  documents: [{ role: "entry", url, observedAt }],
  claims: [claim, { ...claim, excerpt: "North, East (typed)" }],
  artistListMode: "additive",
  lineupScope: "announcement",
  warnings: candidate.warnings,
  requiredFields: ["lineup"],
};
function check({ data = candidate, proof = report, scope = authority, version = 4 } = {}) {
  return verifyProgramCandidateEvidence(
    { candidate: data },
    entry,
    scope,
    { version, year: editionYear },
    undefined,
    undefined,
    { status: "parsed", value: proof },
    binding,
  );
}

test("complete candidate preserves repeated evidence and warnings without fabricating dates", () => {
  const result = check();
  assert.equal(result.status, "verified");
  assert.deepEqual(result.candidate, candidate);
  assert.deepEqual(result.fields, ["lineup"]);
  assert.deepEqual(
    result.verifiedEvidence,
    report.claims.map(({ excerpt }) => ({
      ...evidence,
      adapter: "recipe-program",
      contentHash: digest,
      excerpt,
    })),
  );
});

test("each claim, required field, disposition, document and credit must agree with the independent verifier", () => {
  for (const change of [
    { warnings: [] },
    { requiredFields: ["endDate"] },
    { claims: [claim] },
    { claims: [claim, { ...claim, value: ["East", "North"] }] },
    { claims: [claim, { ...claim, role: "other" }] },
    { claims: [claim, { ...claim, field: "headliners" }] },
    { lineupScope: undefined },
    { artistListMode: undefined },
    { editionYear: 2026 },
    { documents: [{ role: "entry", url: origin + "/archive", observedAt }] },
  ])
    assert.equal(check({ proof: { ...report, ...change } }).status, "blocked");
  for (const change of [
    { evidence: [evidence, { ...evidence, contentHash: "a".repeat(64) }] },
    { evidence: [evidence, { ...evidence, sourceUrl: origin + "/old" }] },
    { observedEditionYears: [2026, 2027] },
    { fieldEditionYears: { lineup: [2026] } },
    { startDate: "2027-01-02" },
    { warnings: [] },
  ])
    assert.equal(check({ data: { ...candidate, ...change } }).status, "blocked");
  assert.equal(check({ version: 5 }).status, "blocked");
  const stricter = { ...storedVerification, completeCandidate: { requiredFields: ["startDate"] } };
  const scope = { ...authority, evidenceAuthority: { storedVerification: stricter } };
  assert.equal(
    check({ scope, proof: { ...report, requiredFields: ["startDate"] } }).status,
    "blocked",
  );
});

test("a separately confirmed edition interval can support repair without proposing date changes", () => {
  const editionInterval = { startDate: "2027-01-15", endDate: "2027-01-16" };
  const result = check({ proof: { ...report, editionInterval } });
  assert.equal(result.status, "verified");
  assert.deepEqual(result.editionInterval, editionInterval);
  assert.equal(result.candidate.startDate, undefined);
  for (const startDate of ["2026-01-15", "2027-01-17", "2027-01-32"])
    assert.equal(
      check({ proof: { ...report, editionInterval: { ...editionInterval, startDate } } }).status,
      "blocked",
    );
});

test("undated lineup claims retain the registered source and use the exact fetched document", () => {
  const sourceUrl = origin + "/news/2027-release2/";
  const article = { ...entry, stepId: "article", url: sourceUrl };
  const parent = { ...entry, body: '<a href="/news/2027-release2/">Edition</a>' };
  const followLinkPattern = "^/news/2027-release\\d+/?$";
  const linkedHtml = { children: [{ kind: "followLink", role: "article", followLinkPattern }] };
  const testCase = (linked, target = sourceUrl) => {
    const role = linked ? "article" : "entry";
    const documentRoles = { lineup: role };
    const scope = {
      ...authority,
      allowedFields: ["lineup"],
      evidenceAuthority: { storedVerification: { ...storedVerification, documentRoles } },
    };
    const documents = [...report.documents];
    if (linked) documents.push({ role, url: target, observedAt });
    const value = {
      ...report,
      documents,
      claims: report.claims.map((item) => ({ ...item, role })),
    };
    return verifyProgramCandidateEvidence(
      { candidate },
      linked ? parent : entry,
      scope,
      { version: 4, year: editionYear },
      linked ? { ...article, url: target } : undefined,
      undefined,
      { status: "parsed", value },
      linked
        ? { ...binding, linkedHtml }
        : { ...binding, registeredFetchUrl: true, entryFetchPath: new URL(sourceUrl).pathname },
    );
  };
  for (const linked of [true, false]) {
    const result = testCase(linked);
    assert.equal(result.status, "verified");
    assert.equal(result.candidate.sourceUrl, url);
    assert.equal(result.verifiedEvidence[0].sourceUrl, sourceUrl);
    assert.equal(result.verifiedEvidence[0].contentHash, digest);
  }
  assert.equal(testCase(true, origin + "/news/2027-release3/").status, "blocked");
});

test("a complete candidate requires an audited, nonempty subset of its allowed fields", () => {
  const selection = {
    profile: "candidate",
    allowedFields: authority.allowedFields,
    version: 1,
    registrationAuditId: "registration",
    authorityAuditId: "authority",
    programSha256: digest,
    manifestSha256: digest,
    baselineSha256: digest,
    outputSha256: digest,
    expiresAt: observedAt,
    acquisition: [
      { requestedUrl: url, finalUrl: url, redirects: [], contentType: "text/html", status: 200 },
    ],
  };
  const read = (verification) =>
    programSelectionEvidence.safeParse({
      ...selection,
      evidenceAuthority: { storedVerification: verification },
    }).success;
  assert.equal(read(storedVerification), true);
  for (const requiredFields of [[], ["city"], ["lineup", "lineup"]])
    assert.equal(read({ ...storedVerification, completeCandidate: { requiredFields } }), false);
  assert.equal(read({ ...storedVerification, partialAnnouncement: true }), false);
  assert.equal(read({ ...storedVerification, documentRoles: { lineup: "entry" } }), false);
});
