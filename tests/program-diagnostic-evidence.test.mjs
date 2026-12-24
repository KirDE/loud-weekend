import assert from "node:assert/strict";
import test from "node:test";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { recipeSourceAuthorityReview } from "../lib/ingestion/recipes/source-authority.ts";
import { programSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";

const sha256 = "d".repeat(64);
const origin = "https://example.test";
const url = origin + "/";
const editionYear = 2027;
const observedAt = "2026-12-10T00:00:00.000Z";
const text = "No announcement for 2027";
const body =
  '<head><link rel="canonical" href="' + url + '"></head><main><p>' + text + "</p></main>";
const entry = { stepId: "entry", format: "html", body, url, observedAt };
const draft = { origin, entryPath: "/", editionYear, documentPaths: ["/"] };
const storedVerification = { sha256, reviewOnly: true, diagnosticOnly: true };
const evidenceAuthority = { storedVerification };
const scope = { profile: "candidate", allowedFields: [], evidenceAuthority };
const authority = { ...scope, festivalSlug: "sample", sourceUrl: url, editionYear };
const candidate = {
  schemaVersion: 1,
  festivalSlug: "sample",
  sourceUrl: url,
  fetchedAt: observedAt,
  observedEditionYears: [],
  evidence: [],
  warnings: [text],
};
const edition = { role: "entry", selector: "p", text };
const report = { status: "confirmed", editionYear, scope: "main", edition, claims: [] };

function verify({
  document = {},
  change = {},
  proof = {},
  value = { ...report, ...proof },
  binding = {},
  scope = {},
  child,
  year = editionYear,
} = {}) {
  return verifyProgramCandidateEvidence(
    { candidate: { ...candidate, ...change } },
    [{ ...entry, ...document }, child].filter(Boolean),
    { ...authority, ...scope },
    { version: 4, year },
    { ...draft, ...binding },
    { status: "parsed", value },
  );
}

test("a diagnostic needs one visible independent current edition notice and no catalogue claims", () => {
  assert.deepEqual(verify(), { status: "diagnostic", candidate });
  for (const input of [
    { document: { body: body.replace("<p>", "<p hidden>") } },
    { document: { body: body.replace("</main>", "<p>" + text + "</p></main>") } },
    { document: { body: body.replace(url, origin + "/foreign") } },
    { document: { body: body.replace("2027", "2026") } },
    { document: { stepId: "child" } },
    { binding: { entryFetchPath: "/other" } },
    { year: 2026 },
    { child: entry },
    { change: { warnings: [] } },
    { change: { warnings: [text, text] } },
    { change: { warnings: ["Other"] } },
    { change: { observedEditionYears: [2027] } },
    { change: { ticketsUrl: url } },
    { change: { status: "partial" } },
    { change: { lineup: ["Artist"] } },
    { proof: { status: "withheld" } },
    { proof: { editionYear: 2026 } },
    { proof: { edition: { ...edition, role: "child" } } },
    { proof: { edition: { ...edition, text: "Other" } } },
    { proof: { claims: [{ field: "status", value: "partial", witness: edition }] } },
    { scope: { allowedFields: ["ticketsUrl"] } },
  ])
    assert.equal(verify(input).status, "blocked", JSON.stringify(input));
});

test("a notice is found among nested matches without reading the region for each of them", () => {
  const read = (markup) => {
    const nested = "<p><object>".repeat(240) + markup + "x ".repeat(130_000);
    const changed = body.replace("</main>", nested + "</main>");
    return withinCpuBudget(() => verify({ document: { body: changed } })).status;
  };
  assert.equal(read("<b hidden>" + text + "</b>"), "diagnostic");
  assert.equal(read("<p>" + text + "</p>"), "blocked");
});

test("a recognized holding page requires two empty results and a pinned quiet scope", () => {
  const quiet = { ...storedVerification, noAnnouncement: true };
  const change = { warnings: [] };
  const value = { status: "noAnnouncement" };
  const input = {
    scope: { evidenceAuthority: { storedVerification: quiet } },
    document: { body: "<main>Coming soon</main>" },
    change,
    value,
  };
  const observed = verify(input);
  assert.equal(observed.status, "verified");
  assert.deepEqual(observed.candidate, { ...candidate, ...change });
  assert.deepEqual(observed.verifiedEvidence, []);
  for (const extra of [
    { scope: {} },
    { scope: { allowedFields: ["lineup"] } },
    { document: { body: " " } },
    { document: { url: origin + "/other" } },
    { year: 2026 },
    { value: report },
    { value: { status: "withheld" } },
    { value: { ...value, editionYear } },
    { change: {} },
    { change: { ...change, observedEditionYears: [editionYear] } },
    { change: { ...change, artistListMode: "additive" } },
    { change: { ...change, ticketsUrl: url } },
    { value: report, change: {}, document: {} },
  ])
    assert.equal(verify({ ...input, ...extra }).status, "blocked", JSON.stringify(extra));
});

test("only explicit direct diagnostic review can authorize this paired empty write scope", () => {
  const review = {
    version: 1,
    sourceSha256: sha256,
    pairSha256: sha256,
    legacyCommitSha: "9".repeat(40),
    inventoryEvidenceSha256: sha256,
    verificationSha256: sha256,
    fields: ["diagnostic"],
    effects: ["manualReview"],
    transport: "directEntry",
  };
  assert(recipeSourceAuthorityReview.safeParse(review).success);
  for (const change of [
    { fields: ["diagnostic", "lineup"] },
    { effects: ["publication", "manualReview"] },
    { effects: ["provider"] },
    { transport: "composedDocuments" },
    { verificationSha256: undefined },
  ])
    assert(!recipeSourceAuthorityReview.safeParse({ ...review, ...change }).success);
  const acquisition = {
    requestedUrl: url,
    finalUrl: url,
    status: 200,
    redirects: [],
    contentType: "text/html",
  };
  const selection = {
    ...scope,
    version: 1,
    registrationAuditId: "reg",
    authorityAuditId: "scope",
    programSha256: sha256,
    manifestSha256: sha256,
    baselineSha256: sha256,
    outputSha256: sha256,
    expiresAt: observedAt,
    acquisition: [acquisition],
  };
  assert(programSelectionEvidence.safeParse(selection).success);
  for (const change of [
    { allowedFields: ["lineup"] },
    { acquisition: [{ ...acquisition, contentType: null }] },
    { acquisition: [acquisition, acquisition] },
    { evidenceAuthority: { ...evidenceAuthority, archiveOnly: true } },
    ...[
      { reviewOnly: undefined },
      { diagnosticOnly: undefined },
      { diagnosticOnly: undefined, noAnnouncement: true },
      { reviewOnly: undefined, noAnnouncement: true },
      { documentRoles: {} },
      { reviewRosterAdditions: true },
      { reviewLineupChanges: true },
    ].map((extra) => ({
      evidenceAuthority: { storedVerification: { ...storedVerification, ...extra } },
    })),
  ])
    assert(!programSelectionEvidence.safeParse({ ...selection, ...change }).success);
});
