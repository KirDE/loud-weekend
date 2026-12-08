import assert from "node:assert/strict";
import { test } from "node:test";
import { ROCK_WERCHTER_TERMS as terms } from "../lib/ingestion/adapters/edition-organizer.ts";
import { buildOrganizerMigrationLedger } from "../lib/ingestion/recipe-migration-ledger.ts";
import { reportOrganizerMigrationCase } from "../lib/ingestion/recipe-migration-organizer.ts";

const { origin, pathname: termsPath } = new URL(terms);
const observedAt = "2026-12-01T10:00:00.000Z";
const html = (path, body) => ({ url: origin + path, format: "html", body, observedAt });
const baseline = { startDate: "2027-07-01", endDate: "2027-07-04", organizerName: null };
const reader = (selector) => ({ kind: "html", selector });
const revisions = { legacy: "a".repeat(40), recipe: "b".repeat(40) };
const organizer = "Sample Festivals SA/NV";
const input = {
  source: {
    id: "organizer-fixture",
    editionId: "edition-fixture",
    editionYear: 2027,
    enabled: true,
    parserKey: "manual_review",
    strategies: ["manual_review"],
    festivalSlug: "rock-werchter",
    url: terms,
  },
  baseline,
  binding: {
    version: 1,
    bindingId: "organizer-fixture",
    revision: 1,
    editionYear: 2027,
    origin,
    entryPath: "/",
    documentPaths: ["/", termsPath],
  },
  recipe: {
    version: 1,
    recipeId: "organizer-fixture",
    revision: 1,
    steps: [
      {
        id: "home",
        access: { kind: "entry" },
        format: "html",
        edition: reader("#year"),
        fields: {},
      },
      {
        id: "organizer",
        access: { kind: "link", from: "home", selector: "#terms", targetPath: termsPath },
        format: "html",
        edition: reader("#year"),
        fields: { organizerName: reader(".organizer-name") },
      },
    ],
  },
  captures: [
    html("/", `<p id="year">2027</p><a id="terms" href="${termsPath}">Terms</a>`),
    html(
      termsPath,
      `<!doctype html><title>Conditions of sale | Rock Werchter 2027</title>` +
        `<link rel="canonical" href="${terms}"><p id="year">2027</p>` +
        '<header><div class="header__content"><time>1-2-3-4 July 2027</time></div></header>' +
        "<main><h1>Conditions of sale</h1><div data-cb-wysiwyg><h3>1. Preamble</h3>" +
        "<p>TICKET DISTRIBUTOR refers to SELLER BELGIUM NV - BRUSSELS.</p>" +
        `<p>ORGANISER refers to <span class="organizer-name">${organizer}</span> - Example Street - MECHELEN.</p>` +
        "<h3>2. Tickets</h3></div></main>",
    ),
  ],
  expiresAt: "2026-12-03T10:00:00.000Z",
  replayAt: "2026-12-02T10:00:00.000Z",
};

const directTerms = {
  ...input,
  binding: { ...input.binding, entryPath: termsPath, documentPaths: [termsPath] },
  recipe: {
    ...input.recipe,
    steps: [{ ...input.recipe.steps[1], access: { kind: "entry" } }],
  },
  captures: [input.captures[1]],
  reviewedName: organizer,
};

test("registered terms with a year marker cannot prove an organizer edition interval", () => {
  const report = reportOrganizerMigrationCase(directTerms, revisions);
  assert.equal(report.recipeOrganizerDecision, "blocked");
  assert.equal(report.recipeOrganizerBlocker, "recipeEditionDatesUnproven");
  assert.deepEqual(report.observed, { legacy: organizer, recipe: organizer });
  assert.equal(report.recipeEntryUrl, terms);
  assert.equal(report.recipeOrganizerEvidence.url, terms);

  const shifted = structuredClone(directTerms);
  shifted.captures[0].body = shifted.captures[0].body.replace("1-2-3-4 July", "2-3-4-5 July");
  const wrongDates = reportOrganizerMigrationCase(shifted, revisions);
  assert.equal(wrongDates.recipeOrganizerDecision, "blocked");
  assert.equal(wrongDates.recipeOrganizerBlocker, "recipeEditionDatesUnproven");
  assert.equal(wrongDates.recipeOrganizerEvidence.url, terms);
  assert.notEqual(
    wrongDates.recipeOrganizerEvidence.documentSha256,
    report.recipeOrganizerEvidence.documentSha256,
  );
  const publicationDifference = ({ section, key }) =>
    section === "decision" && key === "publicationEligibility";
  assert.ok(report.comparison.differences.some(publicationDifference));
  assert.ok(!wrongDates.comparison.differences.some(publicationDifference));
});

test("a direct legacy terms reader and recipe discovery retain the different proof paths", () => {
  const reviewed = { ...input, reviewedName: organizer };
  const report = reportOrganizerMigrationCase(reviewed, revisions);
  assert.deepEqual(report.observed, { legacy: organizer, recipe: organizer });
  assert.equal(report.recipeDiscoveryComplete, true);
  assert.equal(report.migrationStatus, "blocked");
  assert.equal(report.recipeOrganizerBlocker, "recipeEntryDoesNotMatchRegisteredSource");
  assert.equal(report.recipeEntryUrl, origin + "/");
  assert.equal(report.recipeOrganizerEvidence.url, terms);
  assert.ok(report.comparison.differences.some(({ key }) => key === "evidence"));
  assert.deepEqual(
    reportOrganizerMigrationCase({ ...reviewed, captures: input.captures.toReversed() }, revisions),
    report,
  );
});

test("an organizer from the discovery page cannot count as registered terms evidence", () => {
  const homeClaim = structuredClone(input);
  homeClaim.recipe.steps[0].fields.organizerName = reader(".organizer-name");
  homeClaim.recipe.steps[1].fields = {};
  homeClaim.captures[0].body += `<span class="organizer-name">${organizer}</span>`;
  const report = reportOrganizerMigrationCase({ ...homeClaim, reviewedName: organizer }, revisions);
  assert.deepEqual(report.observed, { legacy: organizer, recipe: organizer });
  assert.equal(report.recipeOrganizerDecision, "blocked");
  assert.equal(report.recipeOrganizerBlocker, "organizerPageMismatch");
  assert.equal(report.recipeOrganizerEvidence.url, origin + "/");
});

test("lack of recipe discovery evidence does not erase the legacy terms observation", () => {
  const missing = reportOrganizerMigrationCase(
    { ...input, captures: [input.captures[1]] },
    revisions,
  );
  assert.deepEqual(missing.observed, { legacy: organizer, recipe: null });
  assert.equal(missing.recipeDiscoveryComplete, false);
  assert.equal(missing.comparison.status, "unresolvedDifference");
  assert.throws(
    () =>
      reportOrganizerMigrationCase(
        {
          ...input,
          source: { ...input.source, editionYear: 2026 },
        },
        revisions,
      ),
    /pinned edition/,
  );
});

test("the sealed organizer report separates missing intent, conflicting intent and missing claims", () => {
  const noIntent = reportOrganizerMigrationCase(
    { ...directTerms, reviewedName: undefined },
    revisions,
  );
  assert.equal(noIntent.recipeOrganizerDecision, "notEvaluated");
  assert.equal(noIntent.migrationStatus, "blocked");
  assert.ok(noIntent.evidenceGaps.includes("protectedDecisionNotEvaluated"));
  const wrongName = reportOrganizerMigrationCase(
    { ...directTerms, reviewedName: "Wrong" },
    revisions,
  );
  assert.equal(wrongName.recipeOrganizerBlocker, "intentMismatch");
  const missingDates = reportOrganizerMigrationCase(
    {
      ...directTerms,
      baseline: { ...baseline, startDate: null },
    },
    revisions,
  );
  assert.equal(missingDates.recipeOrganizerBlocker, "recipeEditionDatesUnproven");
  const missingDiscovery = reportOrganizerMigrationCase(
    {
      ...input,
      reviewedName: organizer,
      captures: [input.captures[1]],
    },
    revisions,
  );
  assert.equal(missingDiscovery.recipeOrganizerBlocker, "unsupportedClaims");
});

test("organizer ledger cannot accept successful cases without recipe date evidence", () => {
  const binding = {
    sourceId: input.source.id,
    editionId: input.source.editionId,
    lane: "organizerDiscovery",
  };
  function retain(captured) {
    const report = reportOrganizerMigrationCase(captured, revisions);
    const { inputDigest, baselineDigest } = report.comparison.context.legacy;
    return { input: captured, inputDigest, baselineDigest };
  }
  const cases = {
    unchanged: retain({ ...directTerms, baseline: { ...baseline, organizerName: organizer } }),
    changed: retain(directTerms),
    failure: retain({ ...directTerms, captures: [] }),
  };
  const ledger = buildOrganizerMigrationLedger(binding, revisions, cases);
  assert.equal(ledger.status, "blocked");
  assert.deepEqual(
    ledger.cases.map(({ report }) => report.recipeOrganizerDecision),
    ["blocked", "blocked", "blocked"],
  );
  assert.deepEqual(
    ledger.cases.map(({ blocker }) => blocker),
    ["unexpectedRecipeDecision", "unexpectedRecipeDecision", "unresolvedDifference"],
  );
  assert.deepEqual(ledger, JSON.parse(JSON.stringify(ledger)));
  const mismatched = buildOrganizerMigrationLedger(binding, revisions, {
    changed: cases.unchanged,
  });
  assert.equal(mismatched.cases[1].blocker, "unexpectedRecipeDecision");
  const wrongBaseline = structuredClone(cases);
  wrongBaseline.changed.input.baseline.organizerName = "Other Organizer";
  assert.equal(
    buildOrganizerMigrationLedger(binding, revisions, wrongBaseline).cases[1].blocker,
    "retainedPinMismatch",
  );
});
