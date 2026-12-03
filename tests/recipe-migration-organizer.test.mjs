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

test("a direct legacy terms reader and recipe discovery retain the different proof paths", () => {
  const report = reportOrganizerMigrationCase(input, revisions);
  assert.deepEqual(report.observed, { legacy: organizer, recipe: organizer });
  assert.equal(report.recipeDiscoveryComplete, true);
  assert.equal(report.migrationStatus, "blocked");
  assert.ok(report.comparison.differences.some(({ key }) => key === "evidence"));
  assert.deepEqual(
    reportOrganizerMigrationCase({ ...input, captures: input.captures.toReversed() }, revisions),
    report,
  );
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

test("the sealed organizer decision requires exact intent and a valid pinned interval", () => {
  const reviewed = { ...input, reviewedName: organizer };
  const report = reportOrganizerMigrationCase(reviewed, revisions);
  assert.equal(report.recipeOrganizerDecision, "planned");
  assert.equal(report.migrationStatus, "blocked");
  assert.ok(report.evidenceGaps.includes("protectedApplicationNotEvaluated"));
  const wrongName = reportOrganizerMigrationCase({ ...reviewed, reviewedName: "Wrong" }, revisions);
  assert.equal(wrongName.recipeOrganizerBlocker, "intentMismatch");
  const missingDates = reportOrganizerMigrationCase(
    {
      ...reviewed,
      baseline: { ...baseline, startDate: null },
    },
    revisions,
  );
  assert.equal(missingDates.recipeOrganizerBlocker, "invalidOrganizer");
  const missingDiscovery = reportOrganizerMigrationCase(
    {
      ...reviewed,
      captures: [input.captures[1]],
    },
    revisions,
  );
  assert.equal(missingDiscovery.recipeOrganizerBlocker, "unsupportedClaims");
});

test("organizer ledger separates unchanged names, proposed changes and missing discovery", () => {
  const binding = {
    sourceId: input.source.id,
    editionId: input.source.editionId,
    lane: "organizerDiscovery",
  };
  const reviewed = { ...input, reviewedName: organizer };
  function retain(captured) {
    const report = reportOrganizerMigrationCase(captured, revisions);
    const { inputDigest, baselineDigest } = report.comparison.context.legacy;
    return { input: captured, inputDigest, baselineDigest };
  }
  const cases = {
    unchanged: retain({ ...reviewed, baseline: { ...baseline, organizerName: organizer } }),
    changed: retain(reviewed),
    failure: retain({ ...reviewed, captures: [input.captures[1]] }),
  };
  const ledger = buildOrganizerMigrationLedger(binding, revisions, cases);
  assert.equal(ledger.status, "blocked");
  assert.deepEqual(
    ledger.cases.map(({ report }) => report.recipeOrganizerDecision),
    ["planned", "planned", "blocked"],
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
