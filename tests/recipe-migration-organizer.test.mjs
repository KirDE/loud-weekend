import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ROCK_WERCHTER_TERMS as terms } from "../lib/ingestion/adapters/edition-organizer.ts";
import { buildOrganizerMigrationLedger } from "../lib/ingestion/recipe-migration-ledger.ts";
import { reportOrganizerMigrationCase } from "../lib/ingestion/recipe-migration-organizer.ts";
import { replaySealedRecipe, sealRecipeCaptures } from "../lib/ingestion/recipes/sealed-replay.ts";
import { validateRecipePair } from "../lib/ingestion/recipes/schema.ts";
import {
  organizerFixtureBinding,
  organizerFixtureName,
  organizerFixtureRecipe,
  organizerTermsHtml,
} from "./support/recipe-organizer.ts";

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

function intervalTerms(body = organizerTermsHtml()) {
  return {
    ...directTerms,
    binding: organizerFixtureBinding,
    recipe: organizerFixtureRecipe,
    reviewedName: organizerFixtureName,
    captures: [html(termsPath, body)],
  };
}

test("the registered direct terms recipe plans from the captured dates in the plain organizer clause", () => {
  const report = reportOrganizerMigrationCase(intervalTerms(), revisions);
  assert.deepEqual(report.observed, { legacy: organizerFixtureName, recipe: organizerFixtureName });
  assert.equal(report.recipeOrganizerDecision, "planned");
  assert.equal(report.recipeOrganizerEvidence.url, terms);
  assert.deepEqual(report.recipeOrganizerInterval, {
    startDate: "2027-07-01",
    endDate: "2027-07-04",
    selector: "body > header > .header__content > time",
  });
  const shifted = reportOrganizerMigrationCase(
    intervalTerms(organizerTermsHtml("2-3-4-5 July 2027")),
    revisions,
  );
  assert.equal(shifted.recipeOrganizerDecision, "blocked");
  assert.equal(shifted.recipeOrganizerBlocker, "recipeEditionDatesMismatch");
  assert.equal(shifted.recipeOrganizerInterval.startDate, "2027-07-02");
  const differentEnd = reportOrganizerMigrationCase(
    { ...intervalTerms(), baseline: { ...baseline, endDate: "2027-07-05" } },
    revisions,
  );
  assert.equal(differentEnd.recipeOrganizerBlocker, "recipeEditionDatesMismatch");
});

test("the direct organizer step rejects missing, mixed, ambiguous and foreign evidence", () => {
  const body = organizerTermsHtml();
  for (const [label, invalid] of [
    ["missing interval", body.replace(/<time>.*?<\/time>/u, "")],
    ["hidden interval", body.replace("<time>", "<time aria-hidden='true'>")],
    ["collapsed interval", body.replace("<time>", '<time style="visibility: collapse">')],
    ["zero opacity percent", body.replace("<time>", '<time style="opacity: 0%">')],
    ["duplicate interval", body.replace("</time>", "</time><time>1-2-3-4 July 2027</time>")],
    ["invalid calendar", organizerTermsHtml("29-30-31-32 July 2027")],
    ["nonconsecutive days", organizerTermsHtml("1-2-4-5 July 2027")],
    ["different edition", organizerTermsHtml("1-2-3-4 July 2026")],
    ["foreign canonical", body.replace(terms, "https://foreign.example/terms")],
    ["missing canonical", body.replace(/<link rel="canonical"[^>]+>/u, "")],
    [
      "duplicate canonical",
      body.replace("</head>", `<link rel="canonical" href="${terms}"></head>`),
    ],
    [
      "contradictory body canonical",
      body.replace("</body>", '<link rel="canonical" href="https://foreign.example/"></body>'),
    ],
    ["hidden organizer", body.replace("<p>ORGANISER", "<p hidden>ORGANISER")],
    ["wrong definition section", body.replace("1. Preamble", "8. Ticket Refunds")],
    ["wrong main heading", body.replace("<h1>Conditions of sale", "<h1>Ticket details")],
    ["unmarked definition container", body.replace("<div data-cb-wysiwyg>", "<div>")],
    ["invalid company name", organizerTermsHtml(undefined, "@@@ invalid company")],
    ["seller only", body.replace("<p>ORGANISER", "<p>SELLER")],
    [
      "duplicate organizer",
      body.replace("<h3>2. Tickets", "<p>ORGANISER refers to Other SA - City.</p><h3>2. Tickets"),
    ],
    [
      "competing organizer outside the selected row",
      body.replace("</main>", "<aside><p>ORGANISER refers to Other SA - City.</p></aside></main>"),
    ],
    [
      "competing organizer with a different case",
      body.replace("<h3>2. Tickets", "<p>Organiser refers to Other SA - City.</p><h3>2. Tickets"),
    ],
  ]) {
    const report = reportOrganizerMigrationCase(intervalTerms(invalid), revisions);
    assert.equal(report.recipeOrganizerDecision, "blocked", label);
    assert.equal(report.recipeOrganizerInterval, null, label);
    assert.equal(report.observed.recipe, null, label);
  }
  const scoped = intervalTerms(
    body.replace('class="row__inner">', 'class="row__inner"><p id="year">2027</p>'),
  );
  scoped.recipe = structuredClone(scoped.recipe);
  const [step] = scoped.recipe.steps;
  step.section = ".row__inner";
  step.edition = reader("#year");
  step.fields.organizerName.selector = "div > p";
  step.organizerInterval.selector = "time";
  const report = reportOrganizerMigrationCase(scoped, revisions);
  assert.equal(report.recipeOrganizerDecision, "blocked");
  assert.equal(report.recipeOrganizerInterval, null);
  const foreign = intervalTerms();
  foreign.captures[0].url = "https://foreign.example/conditions-of-sale";
  assert.throws(
    () => reportOrganizerMigrationCase(foreign, revisions),
    /Invalid captured documents/,
  );
});

test("the sealed organizer selector keeps its preamble clause and ignores hidden duplicates", () => {
  const body = organizerTermsHtml().replace(
    "<h3>2. Tickets",
    '<p style="opacity: .0% !important">Organiser refers to Other SA - City.</p><h3>2. Tickets',
  );
  const report = reportOrganizerMigrationCase(intervalTerms(body), revisions);
  assert.deepEqual(report.observed, { legacy: organizerFixtureName, recipe: organizerFixtureName });
  assert.equal(report.recipeOrganizerDecision, "planned");
});

test("an interval recipe admits only one authorized organizer document", () => {
  for (const alter of [
    (fixture) => fixture.binding.documentPaths.push("/elsewhere"),
    ({ recipe }) => recipe.steps.push(input.recipe.steps[1]),
    ({ recipe }) => (recipe.steps[0].fields.lineup = reader(".artist")),
    ({ recipe }) => (recipe.steps[0].organizerInterval.dayCount = 8),
  ]) {
    const fixture = structuredClone(intervalTerms());
    alter(fixture);
    assert.throws(() => validateRecipePair(fixture.binding, fixture.recipe));
  }
});

test("an omitted interval keeps the stored v1 pair hash and the historical year-only preview", () => {
  const digest = createHash("sha256")
    .update(JSON.stringify({ binding: directTerms.binding, recipe: directTerms.recipe }))
    .digest("hex");
  const { manifest, sha256 } = sealRecipeCaptures(
    directTerms.binding,
    directTerms.recipe,
    directTerms.captures,
    directTerms.expiresAt,
  );
  assert.equal(manifest.pairSha256, digest);
  const restored = replaySealedRecipe(
    directTerms.binding,
    directTerms.recipe,
    sha256,
    manifest,
    directTerms.captures,
    directTerms.replayAt,
  );
  assert.equal(restored.status, "replayed");
  assert.equal(restored.preview.observations.organizerName.value, organizer);
  assert.ok(!Object.hasOwn(restored.preview.observations.organizerName, "interval"));
});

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
