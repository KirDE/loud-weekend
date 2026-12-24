import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminLineupPages } from "../components/AdminLineupPages.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { programReviewPreview } from "../lib/ingestion/recipes/program-review-preview.ts";
import { diagnoseRecipeReplay } from "../lib/ingestion/recipes/replay.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";

const origin = "https://festival.example.test";
const url = `${origin}/`;
const observedAt = "2026-12-24T10:00:00.000Z";
const editionYear = 2027;
const body = "<h1>Festival <b>2027</b></h1><p>North</p><p>East</p>";
const digest = createHash("sha256").update(body).digest("hex");
const capture = { url, format: "html", observedAt, body };
const statements = [
  { lineupPage: "full" },
  { lineupPage: "excerpt" },
  {}, // Nobody has compared the page with the official bill.
];
const bindingWith = (statement) => ({
  version: 1,
  bindingId: "festival-2027",
  revision: 1,
  editionYear,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
  ...statement,
});

const additive = { artistListMode: "additive", lineupScope: "announcement" };
const acts = ["North", "East"];
const authority = {
  sourceUrl: url,
  festivalSlug: "sample",
  editionYear,
  profile: "candidate",
  allowedFields: ["lineup"],
  evidenceAuthority: {
    storedVerification: {
      sha256: digest,
      documentRoles: { lineup: "entry" },
      completeCandidate: { requiredFields: ["lineup"] },
    },
  },
};
const baseline = { version: 4, year: editionYear };
const candidateWith = (mode) => ({
  schemaVersion: 1,
  festivalSlug: "sample",
  sourceUrl: url,
  fetchedAt: observedAt,
  observedEditionYears: [editionYear],
  fieldEditionYears: { lineup: [editionYear] },
  warnings: [],
  lineup: acts,
  evidence: [{ field: "lineup", sourceUrl: url, observedAt }],
  ...mode,
});
const reportWith = (mode) => ({
  status: "confirmed",
  editionYear,
  documents: [{ role: "entry", url, observedAt }],
  claims: [{ field: "lineup", value: acts, role: "entry", excerpt: "North East" }],
  warnings: [],
  requiredFields: ["lineup"],
  ...mode,
});

function verify(statement, mode) {
  return verifyProgramCandidateEvidence(
    { candidate: candidateWith(mode) },
    [{ stepId: "entry", ...capture }],
    authority,
    baseline,
    bindingWith(statement),
    { status: "parsed", value: reportWith(mode) },
  );
}

test("a binding states a full page or an excerpt, and no statement stays unknown", () => {
  for (const statement of statements)
    assert.equal(recipeBinding.parse(bindingWith(statement)).lineupPage, statement.lineupPage);
  assert.ok(!("lineupPage" in recipeBinding.parse(bindingWith({}))));
  for (const lineupPage of ["complete", "", null, true])
    assert.equal(recipeBinding.safeParse(bindingWith({ lineupPage })).success, false);
});

test("the review evidence of both recipe kinds repeats the statement", () => {
  const reader = (selector) => ({ kind: "html", selector });
  const declarative = {
    version: 1,
    recipeId: "festival",
    revision: 1,
    steps: [
      {
        id: "home",
        access: { kind: "entry" },
        format: "html",
        edition: reader("b"),
        fields: { lineup: reader("p") },
      },
    ],
  };
  for (const statement of statements) {
    const binding = bindingWith(statement);
    const replay = diagnoseRecipeReplay(binding, declarative, [capture]);
    const program = programReviewPreview(
      { binding, recipe: { recipeId: "festival", revision: 1 } },
      [capture],
      { status: "parsed", value: { candidate: candidateWith(additive) } },
      authority,
      baseline,
      { status: "parsed", value: reportWith(additive) },
    );
    assert.equal(program.status, "projected");
    for (const preview of [replay, program.preview]) {
      assert.equal(preview.requiredCollectionComplete, true);
      assert.equal(preview.lineupPage, statement.lineupPage);
      assert.equal("lineupPage" in preview, "lineupPage" in statement);
    }
  }
});

test("an excerpt can add acts but cannot stand for the whole bill", () => {
  for (const statement of statements) assert.equal(verify(statement, additive).status, "verified");
  const replacing = statements.map((statement) => verify(statement, {}).status);
  assert.deepEqual(replacing, ["verified", "blocked", "verified"]);
});

test("the diagnostics name each excerpt and count the unknown pages separately", () => {
  const render = (props) =>
    renderToStaticMarkup(
      createElement(LanguageProvider, null, createElement(AdminLineupPages, props)),
    );
  const html = render({
    full: 3,
    unknown: 7,
    excerpts: [{ id: "source", festivalSlug: "sample", editionYear, url }],
  });
  assert.match(html, /<dt>Excerpt<\/dt><dd>1<\/dd>/);
  assert.match(html, /<dt>Full page<\/dt><dd>3<\/dd>/);
  assert.match(html, /<dt>Not stated<\/dt><dd>7<\/dd>/);
  assert.match(html, new RegExp(`sample 2027.*<a href="${url}"`));
  assert.doesNotMatch(render({ full: 3, unknown: 7, excerpts: [] }), /<li>/);
});
