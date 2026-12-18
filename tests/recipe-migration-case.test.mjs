import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LegacyMigrationParserUnavailableError,
  replaySingleDocumentMigrationCase,
  reportSingleDocumentMigrationCase,
  resolveMigrationLineupLabels,
} from "../lib/ingestion/recipe-migration-case.ts";

import { buildSingleDocumentMigrationLedger } from "../lib/ingestion/recipe-migration-ledger.ts";
import { migrationDigest } from "../lib/ingestion/recipe-migration-parity.ts";
import {
  planLineupReview,
  prepareLineupReview,
} from "../lib/ingestion/recipes/review-lineup-plan.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl,
} from "./support/recipe-lineup-cards.ts";

const url = "https://festival.example/edition";
const at = "2026-12-01T10:00:00.000Z";
const baseline = {
  slug: "fixture",
  name: "Fixture Festival",
  country: "Germany",
  countryCode: "DE",
  headliners: [],
  lineup: ["Original Act"],
  officialUrl: url,
  status: "confirmed",
  editionYear: 2027,
  ticketStatus: "unknown",
  updatedAt: at,
  genres: [],
};
const binding = {
  version: 1,
  bindingId: "fixture",
  revision: 1,
  editionYear: 2027,
  origin: "https://festival.example",
  entryPath: "/edition",
  documentPaths: ["/edition"],
};
const recipe = {
  version: 1,
  recipeId: "fixture",
  revision: 1,
  steps: [
    {
      id: "home",
      access: { kind: "entry" },
      format: "html",
      edition: { kind: "html", selector: "#year" },
      fields: { lineup: { kind: "html", selector: ".artist" } },
    },
  ],
};

function scenario(year, names) {
  const html =
    `<h1 id="year">${year}</h1><time class="festival-start" datetime="${year}-06-01"></time>` +
    names.map((name) => `<p class="artist" data-artist="${name}">${name}</p>`).join("");
  return {
    sourceId: "fixture-source",
    editionId: "fixture-edition",
    baseline,
    artists: [],
    source: {
      festivalSlug: "fixture",
      url,
      strategies: ["html_fallback"],
      refreshPolicy: "daily",
      enabled: true,
      editionYear: 2027,
    },
    binding,
    recipe,
    captures: [{ format: "html", body: html, url, observedAt: at }],
    expiresAt: "2026-12-03T10:00:00.000Z",
    replayAt: "2026-12-02T10:00:00.000Z",
  };
}

function run(year, names) {
  return replaySingleDocumentMigrationCase(scenario(year, names));
}

test("actual legacy extraction and recipe replay share the fixture, preserving evidence and catalogue", () => {
  const names = ["Original Act", "New Act", "Third Act", "Fourth Act"];
  const result = run(2027, names);
  assert.deepEqual(result, run(2027, names));
  assert.deepEqual(result.legacy.extraction.lineup, names);
  assert.deepEqual(result.recipe.replay.observations.lineup.value, names);
  assert.equal(result.legacy.extraction.fetchedAt, result.entry.observedAt);
  assert.equal(
    result.recipe.replay.observations.lineup.evidence.documentSha256,
    result.entry.sha256,
  );
  assert.deepEqual(baseline.lineup, ["Original Act"]);
});

test("wrong edition is not filled from the configured year", () => {
  const result = run(2026, ["Archive Act", "Old Act", "Former Act", "Last Act"]);
  assert.deepEqual(result.legacy.extraction.observedEditionYears, [2026]);
  assert.equal(result.legacy.decision.publishable, false);
  assert.equal(result.recipe.replay.observations.lineup, undefined);
  assert.equal(result.recipe.preview.requiredCollectionComplete, false);
});

const revisions = { legacy: "a".repeat(40), recipe: "b".repeat(40) };

test("historical comparison reports an unavailable official adapter without running a partial dispatcher", () => {
  const input = scenario(2027, ["Original Act", "New Act", "Third Act", "Fourth Act"]);
  input.source.strategies = ["html_fallback", "official_markup"];
  assert.throws(
    () => reportSingleDocumentMigrationCase(input, revisions),
    LegacyMigrationParserUnavailableError,
  );
  const binding = {
    sourceId: input.sourceId,
    editionId: input.editionId,
    lane: "singleDocumentCatalogue",
  };
  const ledger = buildSingleDocumentMigrationLedger(binding, revisions, {
    unchanged: { input, inputDigest: "1".repeat(64), baselineDigest: "2".repeat(64) },
  });
  assert.deepEqual(ledger.cases[0], {
    scenario: "unchanged",
    blocker: "legacyParserUnavailable",
    report: null,
  });
});

test("offline sealed billing distinguishes a new headliner, no-op, and rejected role changes", () => {
  const names = ["Original Act", "Featured Act"];
  const artists = names.map((name, i) => ({
    id: `artist-${i}`,
    slug: `act-${i}`,
    name,
    aliases: [],
  }));
  const identities = artists.map((artist, i) => ({
    ...artist,
    identitySha256: String(i).repeat(64),
  }));
  const fixture = (billing, status = "ANNOUNCED") => {
    const input = scenario(2027, [names[0]]);
    input.recipe = structuredClone(recipe);
    input.recipe.steps[0].section = "#current";
    input.recipe.steps[0].fields.headliners = { kind: "html", selector: ".featured" };
    const featured = `<p class="featured">${names[1]}</p>`;
    input.captures[0].body = `<section id="current">${input.captures[0].body}${featured}</section>`;
    input.artists = structuredClone(artists);
    const roster = [
      {
        artistId: artists[0].id,
        artist: artists[0],
        position: 0,
        billing: "LINEUP",
        status: "ANNOUNCED",
      },
    ];
    if (billing) {
      roster.push({ artistId: artists[1].id, artist: artists[1], position: 1, billing, status });
    }
    input.baseline = {
      ...baseline,
      lineup: roster
        .filter((row) => row.billing === "LINEUP" && row.status === "ANNOUNCED")
        .map(({ artist }) => artist.name),
      headliners: billing === "HEADLINER" && status === "ANNOUNCED" ? [names[1]] : [],
      completeness: "partial",
    };
    input.reviewedLineup = {
      lineup: roster.map(({ artist: { name, aliases }, ...row }) => ({
        ...row,
        artist: { name, aliases },
      })),
      completeness: "PARTIAL",
      finalLineupFingerprint: null,
      identities,
      selection: [
        {
          artistId: artists[0].id,
          billingText: names[0],
          identitySha256: identities[0].identitySha256,
        },
      ],
    };
    return input;
  };
  const plan = (input) => replaySingleDocumentMigrationCase(input).recipe.headlinerPlan;
  const blocked = (reason) => ({ status: "blocked", reason });
  const changed = fixture();
  const report = reportSingleDocumentMigrationCase(changed, revisions);
  assert.equal(report.migrationStatus, "blocked");
  assert.equal(report.recipeLineupDecision, "noChanges");
  assert.deepEqual(report.recipeHeadlinerPlan, { status: "additions", additions: [artists[1].id] });
  assert.deepEqual(plan(fixture("HEADLINER")), { status: "noChanges", additions: [] });
  assert.deepEqual(plan(fixture("LINEUP")), blocked("headlinerChangeRequiresReview"));
  assert.deepEqual(
    plan(fixture("HEADLINER", "CANCELLED")),
    blocked("headlinerChangeRequiresReview"),
  );

  const ambiguous = fixture();
  ambiguous.artists.push({ id: "other", slug: "other", name: "Other Act", aliases: [names[1]] });
  assert.deepEqual(plan(ambiguous), blocked("headlinerIdentityNotEstablished"));
  const bothRoles = fixture();
  bothRoles.captures[0].body = bothRoles.captures[0].body.replace(
    'class="featured"',
    'class="featured artist"',
  );
  assert.deepEqual(plan(bothRoles), blocked("ambiguousHeadlinerBilling"));
  const wrongEdition = fixture();
  wrongEdition.captures[0].body = wrongEdition.captures[0].body.replace("2027", "2026");
  assert.deepEqual(plan(wrongEdition), blocked("headlinerEvidenceUnavailable"));
  const noRoster = fixture();
  delete noRoster.reviewedLineup;
  assert.deepEqual(plan(noRoster), blocked("frozenRosterUnavailable"));
});

test("source report retains decision gaps even with receipts for every measured difference", () => {
  const input = scenario(2027, ["Original Act", "New Act", "Third Act", "Fourth Act"]);
  const report = reportSingleDocumentMigrationCase(input, revisions);
  assert.deepEqual(report, reportSingleDocumentMigrationCase(structuredClone(input), revisions));
  assert.deepEqual(report.observedFields.recipe, ["lineup"]);
  assert.ok(report.observedFields.legacy.includes("startDate"));
  assert.equal(report.comparison.status, "unresolvedDifference");
  assert.ok(report.comparison.differences.some(({ key }) => key === "publicationEligibility"));
  const receipts = report.comparison.differences.map(({ differenceId }) => ({
    category: "verifiedCorrection",
    differenceId,
    evidenceRef: "fixture:evidence",
    approvalRef: "fixture:approval",
  }));
  const withReceipts = reportSingleDocumentMigrationCase(input, revisions, receipts);
  assert.equal(withReceipts.comparison.status, "approvedDifferences");
  assert.equal(withReceipts.migrationStatus, "blocked");
  assert.ok(withReceipts.evidenceGaps.includes("recipePublicationDecisionNotEvaluated"));
});

test("capture failure and catalogue drift retain different reproducible evidence", () => {
  const unchanged = scenario(2027, ["Original Act", "Second Act", "Third Act", "Fourth Act"]);
  unchanged.baseline = {
    ...baseline,
    lineup: ["Original Act", "Second Act", "Third Act", "Fourth Act"],
    startDate: "2027-06-01",
  };
  const failed = { ...unchanged, captures: scenario(2026, ["Archive Act"]).captures };
  const drift = {
    ...unchanged,
    artists: [{ id: "artist-1", slug: "act", name: "Original Act", aliases: [] }],
  };
  const original = reportSingleDocumentMigrationCase(unchanged, revisions).comparison.context
    .legacy;
  const failedReport = reportSingleDocumentMigrationCase(failed, revisions);
  const changedBaseline = reportSingleDocumentMigrationCase(drift, revisions).comparison.context
    .legacy;
  assert.notEqual(failedReport.comparison.context.legacy.inputDigest, original.inputDigest);
  assert.equal(failedReport.comparison.context.legacy.baselineDigest, original.baselineDigest);
  assert.deepEqual(failedReport.observedFields.recipe, []);
  assert.equal(changedBaseline.inputDigest, original.inputDigest);
  assert.notEqual(changedBaseline.baselineDigest, original.baselineDigest);
});

test("single-document lineup pilot runs the protected review planner offline", () => {
  const names = ["Original Act", "New Act", "Third Act", "Fourth Act"];
  const identities = names.map((name, index) => ({
    id: `artist-${index}`,
    name,
    slug: `artist-${index}`,
    aliases: [],
    identitySha256: String(index).repeat(64),
  }));
  const roster = (artists) =>
    artists.map(({ id, name, aliases }, position) => ({
      artistId: id,
      position,
      billing: "LINEUP",
      status: "ANNOUNCED",
      artist: { name, aliases },
    }));
  const fixture = (year, existing) => ({
    ...scenario(year, names),
    artists: identities.map(({ identitySha256: _digest, ...artist }) => artist),
    baseline: {
      ...baseline,
      completeness: "partial",
      lineup: existing.map(({ name }) => name),
      startDate: "2027-06-01",
    },
    reviewedLineup: {
      lineup: roster(existing),
      completeness: "PARTIAL",
      finalLineupFingerprint: null,
      identities,
      selection: identities.map(({ name, id, identitySha256 }) => ({
        billingText: name,
        artistId: id,
        identitySha256,
      })),
    },
  });
  const ledgerBinding = {
    sourceId: "fixture-source",
    editionId: "fixture-edition",
    lane: "singleDocumentCatalogue",
  };
  function retained(input) {
    const { inputDigest, baselineDigest } = replaySingleDocumentMigrationCase(input).snapshot;
    return { input, inputDigest, baselineDigest };
  }
  const cases = {
    unchanged: retained(fixture(2027, identities)),
    changed: retained(fixture(2027, identities.slice(0, 1))),
    failure: retained(fixture(2026, identities)),
  };
  const makeLedger = (retainedCases) =>
    buildSingleDocumentMigrationLedger(ledgerBinding, revisions, retainedCases);
  const ledger = makeLedger(cases);
  assert.deepEqual(ledger, JSON.parse(JSON.stringify(ledger)));
  assert.deepEqual(ledger, makeLedger(structuredClone(cases)));
  assert.equal(ledger.status, "blocked");
  assert.deepEqual(
    ledger.cases.map(({ report }) => report.recipeLineupDecision),
    ["noChanges", "additions", "blocked"],
  );
  const incomplete = makeLedger({ changed: cases.unchanged });
  assert.deepEqual(
    incomplete.cases.map(({ blocker }) => blocker),
    ["missingRetainedCase", "unexpectedRecipeDecision", "missingRetainedCase"],
  );
  const tampered = structuredClone(cases);
  tampered.changed.input.captures[0].body += "<!-- byte drift -->";
  assert.equal(makeLedger(tampered).cases[1].blocker, "retainedPinMismatch");
  const mismatched = structuredClone(cases);
  mismatched.unchanged.input.editionId = "other-edition";
  assert.equal(makeLedger(mismatched).cases[0].blocker, "sourceEditionMismatch");
  const unsupported = buildSingleDocumentMigrationLedger(
    { ...ledgerBinding, lane: "unsupported" },
    revisions,
    cases,
  );
  assert.equal(unsupported.status, "unsupported");
  assert.deepEqual(unsupported.cases, []);

  const changed = fixture(2027, identities.slice(0, 1));
  assert.deepEqual(replaySingleDocumentMigrationCase(changed).recipe.lineupPlan.additions, [
    "artist-1",
    "artist-2",
    "artist-3",
  ]);
  assert.equal(
    reportSingleDocumentMigrationCase(changed, revisions).recipeLineupDecision,
    "additions",
  );
  const expectedIds = identities.map(({ id }) => id);
  const mapped = reportSingleDocumentMigrationCase(changed, revisions);
  for (const side of ["legacy", "recipe"]) {
    assert.deepEqual(
      mapped.lineupIdentities[side].map(({ artistId }) => artistId),
      expectedIds,
    );
  }
  assert.ok(!mapped.evidenceGaps.includes("lineupIdentityNotEstablished"));

  const splitBaseline = structuredClone(changed);
  splitBaseline.artists[1].aliases = ["Only In The Legacy Snapshot"];
  assert.throws(
    () => reportSingleDocumentMigrationCase(splitBaseline, revisions),
    /same frozen artist identities/,
  );
  const splitRoster = structuredClone(changed);
  splitRoster.reviewedLineup.lineup[0].artist.aliases = ["Only In The Roster"];
  assert.throws(
    () => reportSingleDocumentMigrationCase(splitRoster, revisions),
    /roster identities must match/,
  );

  const ambiguous = structuredClone(changed);
  ambiguous.artists.push({
    id: "artist-unselected",
    slug: "unselected",
    name: "Other Act",
    aliases: ["New Act"],
  });
  const held = reportSingleDocumentMigrationCase(ambiguous, revisions);
  assert.equal(
    held.recipeLineupDecision,
    "additions",
    "the protected planner only reads selected IDs",
  );
  assert.deepEqual(held.lineupIdentities.recipe[1], {
    label: "New Act",
    ownerIds: ["artist-1", "artist-unselected"],
    artistId: null,
  });
  assert.ok(held.evidenceGaps.includes("lineupIdentityNotEstablished"));
  assert.equal(held.migrationStatus, "blocked");
  const unchanged = reportSingleDocumentMigrationCase(fixture(2027, identities), revisions);
  assert.equal(unchanged.recipeLineupDecision, "noChanges");
  assert.equal(unchanged.migrationStatus, "blocked");
  assert.ok(unchanged.evidenceGaps.includes("recipeApplicationNotEvaluated"));
  assert.equal(
    reportSingleDocumentMigrationCase(fixture(2026, identities), revisions).recipeLineupDecision,
    "blocked",
  );
  assert.throws(
    () =>
      reportSingleDocumentMigrationCase(
        { ...changed, baseline: { ...changed.baseline, lineup: [] } },
        revisions,
      ),
    /same frozen roster/,
  );
  const stale = structuredClone(changed);
  stale.reviewedLineup.identities[1].identitySha256 = "f".repeat(64);
  assert.deepEqual(replaySingleDocumentMigrationCase(stale).recipe.lineupPlan, {
    status: "blocked",
    reason: "artistIdentityChanged",
  });
});

test("offline lineup review requires the same sealed card and global artist proof as approval", () => {
  const retained = {
    id: "retained",
    slug: "original-act",
    name: "Original Act",
    aliases: [],
    identityState: "UNRESOLVED",
  };
  const added = {
    id: "added",
    slug: "new-act",
    name: "New Act",
    aliases: [],
    identityState: "LINKED",
  };
  const linkedDigest = "a".repeat(64);
  const fixture = (artists) => {
    const input = scenario(2027, []);
    const draft = structuredClone(recipe);
    draft.steps[0].edition = {
      kind: "html",
      selector: "head > title",
      datedTitle: { before: "Showcase ", dayCount: 3 },
    };
    draft.steps[0].fields.lineup = {
      kind: "html",
      selector: ".card",
      cardProof: {
        container: "#grid",
        label: "span",
        link: "a",
        labelAttribute: "data-name",
        hrefPrefix: "/artists/",
        minCards: 1,
        maxCards: 3,
      },
    };
    const cards = artists.map(
      ({ name, slug }) =>
        `<div class="card" data-name="${name.toLowerCase()}">` +
        `<a title="${name}" href="/artists/${slug}/"></a><span>${name}</span></div>`,
    );
    input.recipe = draft;
    input.captures[0].body =
      '<title>Showcase 2027 - June 24-25-26</title><div id="grid">' + cards.join("") + "</div>";
    input.baseline = { ...baseline, completeness: "partial" };
    input.artists = structuredClone([retained, added]);
    const { identityState: _state, ...linked } = added;
    input.reviewedLineup = {
      lineup: [
        {
          artistId: retained.id,
          artist: { name: retained.name, aliases: [] },
          billing: "LINEUP",
          status: "ANNOUNCED",
          position: 0,
        },
      ],
      completeness: "PARTIAL",
      finalLineupFingerprint: null,
      identities: artists.includes(added) ? [{ ...linked, identitySha256: linkedDigest }] : [],
      selection: artists.map(({ id, name }) => ({
        artistId: id,
        billingText: name,
        identitySha256: id === added.id ? linkedDigest : null,
      })),
    };
    return input;
  };
  const unchanged = fixture([retained]);
  const additions = fixture([retained, added]);
  assert.equal(replaySingleDocumentMigrationCase(unchanged).recipe.lineupPlan.status, "noChanges");
  assert.deepEqual(replaySingleDocumentMigrationCase(additions).recipe.lineupPlan.additions, [
    added.id,
  ]);
  const contradictoryLinkedProof = structuredClone(additions);
  contradictoryLinkedProof.artists[1].identityState = "AMBIGUOUS";
  assert.throws(
    () => replaySingleDocumentMigrationCase(contradictoryLinkedProof),
    /linked proof disagrees with the frozen artist state/,
  );
  additions.reviewedLineup.selection[1].identitySha256 = null;
  const blocked = { status: "blocked", reason: "rosterIdentityNotEstablished" };
  assert.deepEqual(replaySingleDocumentMigrationCase(additions).recipe.lineupPlan, blocked);

  const missingCardProof = scenario(2027, [retained.name]);
  const withoutProof = {
    ...unchanged,
    recipe: missingCardProof.recipe,
    captures: missingCardProof.captures,
  };
  assert.deepEqual(replaySingleDocumentMigrationCase(withoutProof).recipe.lineupPlan, blocked);

  const ambiguous = structuredClone(unchanged);
  ambiguous.artists[0].identityState = "AMBIGUOUS";
  const firstReplay = replaySingleDocumentMigrationCase(unchanged);
  const changedState = replaySingleDocumentMigrationCase(ambiguous);
  assert.notEqual(changedState.snapshot.baselineDigest, firstReplay.snapshot.baselineDigest);
  assert.deepEqual(changedState.recipe.lineupPlan, blocked);

  const missingIdentityState = structuredClone(unchanged);
  delete missingIdentityState.artists[0].identityState;
  assert.deepEqual(
    replaySingleDocumentMigrationCase(missingIdentityState).recipe.lineupPlan,
    blocked,
  );

  const aliasCollision = structuredClone(unchanged);
  aliasCollision.artists[1].aliases.push(retained.name);
  assert.deepEqual(replaySingleDocumentMigrationCase(aliasCollision).recipe.lineupPlan, blocked);

  const headliner = structuredClone(unchanged);
  headliner.baseline = {
    ...baseline,
    completeness: "partial",
    lineup: [],
    headliners: [retained.name],
  };
  headliner.reviewedLineup.lineup[0].billing = "HEADLINER";
  assert.deepEqual(replaySingleDocumentMigrationCase(headliner).recipe.lineupPlan, blocked);
  const cancelled = structuredClone(unchanged);
  cancelled.baseline.lineup = [];
  cancelled.reviewedLineup.lineup[0].status = "CANCELLED";
  assert.deepEqual(replaySingleDocumentMigrationCase(cancelled).recipe.lineupPlan, blocked);
});

test("lineup label diagnostics require an exact canonical spelling or a frozen alias", () => {
  const roster = [{ id: "id-1", slug: "fixture-act", name: "Fïxture Act", aliases: [] }];
  const labels = ["Fïxture Act", "Fixture Act"];
  assert.deepEqual(
    resolveMigrationLineupLabels(labels, roster).map(({ artistId }) => artistId),
    ["id-1", null],
  );
  roster[0].aliases.push("Fixture Act");
  assert.deepEqual(
    resolveMigrationLineupLabels(labels, roster).map(({ artistId }) => artistId),
    ["id-1", "id-1"],
  );
});

const scopedDates = { startDate: "2027-08-20", endDate: "2027-08-22" };
const scopedArtists = ["Original Act", "New Act"].map((name, i) => ({
  name,
  id: `scoped-artist-${i}`,
  slug: `scoped-artist-${i}`,
  aliases: [],
  identityState: "LINKED",
}));

function scopedLineupCase(cards) {
  const [retained] = scopedArtists;
  const identities = scopedArtists.map(({ identityState: _state, ...artist }, i) => ({
    ...artist,
    identitySha256: String(i + 1).repeat(64),
  }));
  return {
    ...scenario(2027, []),
    source: {
      festivalSlug: "rock-the-lakes",
      url: datedLineupFixtureUrl,
      strategies: ["official_markup"],
      refreshPolicy: "weekly",
      enabled: true,
      editionYear: 2027,
    },
    baseline: {
      ...baseline,
      ...scopedDates,
      slug: "rock-the-lakes",
      officialUrl: datedLineupFixtureUrl,
      status: "partial",
      completeness: "partial",
      lineup: [retained.name],
    },
    artists: structuredClone(scopedArtists),
    binding: datedLineupFixtureBinding,
    recipe: datedLineupFixtureRecipe,
    captures: [
      {
        format: "html",
        body: datedLineupFixtureHtml(cards),
        url: datedLineupFixtureUrl,
        observedAt: at,
      },
    ],
    reviewedLineup: {
      lineup: [
        {
          artistId: retained.id,
          artist: { name: retained.name, aliases: [] },
          billing: "LINEUP",
          status: "ANNOUNCED",
          position: 0,
        },
      ],
      completeness: "PARTIAL",
      finalLineupFingerprint: null,
      identities,
      selection: identities
        .filter(({ name }) => cards.some((card) => card.name === name))
        .map(({ id, name, identitySha256 }) => ({
          artistId: id,
          billingText: name,
          identitySha256,
        })),
    },
  };
}

test("offline partial links report name-only additions and respect a frozen final roster", () => {
  const [retained] = scopedArtists;
  const input = {
    ...scopedLineupCase([]),
    recipe: {
      ...recipe,
      steps: [
        {
          ...recipe.steps[0],
          section: ".current",
          edition: { kind: "html", selector: "h2", yearAffixes: { before: "Lineup ", after: "" } },
          lineupLinkInterval: {
            dateSelector: ".date-banner",
            dateLabel: {
              daySeparator: ". & ",
              monthPrefix: ". ",
              monthName: "August",
              monthNumber: 8,
            },
            linkContainer: ".artists",
            artistPathPrefix: "/acts/",
            continuationSelector: ".continuation",
            continuationText: "More to come!",
          },
          fields: { lineup: { kind: "html", selector: "a" } },
        },
      ],
    },
  };
  input.reviewedLineup.selection = [];
  input.captures[0].body =
    `<head><link rel="canonical" href="${datedLineupFixtureUrl}"></head>` +
    '<p class="date-banner">20. &amp; 22. August 2027</p>' +
    '<section class="current"><h2>Lineup 2027</h2><div class="artists">' +
    '<a href="/acts/new-credit/">New Credit</a></div>' +
    '<p class="continuation">More to come!</p></section>';
  assert.deepEqual(input.baseline.lineup, [retained.name]);
  const proposed = replaySingleDocumentMigrationCase(input).recipe.lineupPlan;
  assert.equal(proposed.status, "additions");
  assert.deepEqual(proposed.additions, []);
  assert.deepEqual(proposed.proposedArtistCreations, [
    { billingText: "New Credit", officialActPath: "/acts/new-credit/", ownerCount: 0 },
  ]);
  input.baseline.completeness = "complete";
  input.reviewedLineup.completeness = "COMPLETE";
  assert.deepEqual(replaySingleDocumentMigrationCase(input).recipe.lineupPlan, {
    status: "blocked",
    reason: "finalLineupRequiresReview",
  });
});

test("scoped card comparison proves partial no-change and records the blocked linked addition", () => {
  const { input: unchanged } = scopedNoChangeFixture();
  const changed = scopedLineupCase(scopedArtists);
  const retained = reportSingleDocumentMigrationCase(unchanged, revisions);
  const addition = reportSingleDocumentMigrationCase(changed, revisions);
  assert.equal(retained.recipeLineupDecision, "noChanges");
  assert.deepEqual(retained.lineupEdition.downstreamWork, {
    legacy: "noEligiblePublication",
    recipe: "noEligiblePublication",
  });
  assert.equal(addition.recipeLineupDecision, "blocked");
  assert.deepEqual(addition.lineupEdition.expected, scopedDates);
  assert.deepEqual(addition.lineupEdition.legacy, { observed: scopedDates, blocker: null });
  assert.deepEqual(addition.lineupEdition.recipe, { observed: scopedDates, blocker: null });
  assert.equal(addition.lineupEdition.downstreamWork.recipe, "noEligiblePublication");
  assert.ok(addition.evidenceGaps.includes("downstreamProposalNotEvaluated"));
  assert.equal(addition.comparison.status, "unresolvedDifference");
  assert.ok(addition.comparison.differences.some(({ key }) => key === "publicationEligibility"));
  assert.deepEqual(addition.observedFields.recipe, ["endDate", "lineup", "startDate"]);
  const comparison = replaySingleDocumentMigrationCase(changed);
  assert.deepEqual(
    comparison.legacy.extraction.lineup,
    scopedArtists.map(({ name }) => name),
  );
  assert.deepEqual(comparison.recipe.replay.observations.lineup.value, ["Original Act", "New Act"]);
  assert.equal(comparison.legacy.extraction.artistListMode, "additive");
  assert.equal(comparison.legacy.extraction.lineupScope, "announcement");
  assert.deepEqual(comparison.legacy.decision.changes, [
    { kind: "artist_added", field: "lineup", after: "New Act", reviewRequired: false },
  ]);
  assert.equal(comparison.legacy.decision.publishable, true);
  assert.deepEqual(addition.lineupEdition.downstreamWork, {
    legacy: "notEvaluated",
    recipe: "noEligiblePublication",
  });
  assert.ok(addition.comparison.differences.some(({ key }) => key === "proposedDownstreamWork"));
  assert.deepEqual(comparison.recipe.lineupPlan, {
    status: "blocked",
    reason: "scopedLineupNoChangeRequired",
  });
  const legacyChanges = addition.comparison.differences.find(({ key }) => key === "changes");
  assert.equal(legacyChanges.beforeDigest, migrationDigest(comparison.legacy.decision.changes));
  assert.equal(legacyChanges.afterDigest, migrationDigest([]));
  assert.deepEqual(changed.baseline.lineup, ["Original Act"]);
});

test("additive review matches the existing lineage after appending an interleaved linked card", () => {
  const [retained, extra] = scopedArtists;
  const input = scopedLineupCase([extra, retained]);
  input.recipe = structuredClone(input.recipe);
  input.recipe.steps[0].lineupCardInterval.reviewPolicy = "additive";
  input.reviewedLineup.selection[0].identitySha256 = null;
  input.artists[0].identityState = "UNRESOLVED";
  input.reviewedLineup.identities = input.reviewedLineup.identities.slice(1);

  const changed = replaySingleDocumentMigrationCase(input);
  const plan = changed.recipe.lineupPlan;
  assert.equal(plan.status, "additions");
  assert.deepEqual(plan.additions, [extra.id]);
  assert.deepEqual(plan.scopedLineupOrder.sourceOrder, [extra.id, retained.id]);
  assert.deepEqual(plan.scopedLineupOrder.canonicalOrder, [retained.id, extra.id]);
  const report = reportSingleDocumentMigrationCase(input, revisions);
  assert.deepEqual(report.lineupEdition.downstreamWork, {
    legacy: "notEvaluated",
    recipe: "scopedLineupAdditionPolicy",
  });
  assert.ok(report.evidenceGaps.includes("downstreamProposalNotEvaluated"));
  assert.ok(!report.comparison.differences.some(({ key }) => key === "changes"));
  assert.ok(report.comparison.differences.some(({ key }) => key === "proposedDownstreamWork"));

  const missingProof = structuredClone(input);
  missingProof.reviewedLineup.selection[1].identitySha256 = null;
  assert.equal(
    replaySingleDocumentMigrationCase(missingProof).recipe.lineupPlan.reason,
    "rosterIdentityNotEstablished",
  );

  const finalRoster = structuredClone(input);
  finalRoster.baseline.completeness = "complete";
  finalRoster.reviewedLineup.completeness = "COMPLETE";
  assert.equal(
    replaySingleDocumentMigrationCase(finalRoster).recipe.lineupPlan.reason,
    "finalLineupRequiresReview",
  );

  const unannounced = structuredClone(input);
  unannounced.baseline.status = "tba";
  assert.equal(
    replaySingleDocumentMigrationCase(unannounced).recipe.lineupPlan.reason,
    "scopedLineupEditionNotPublished",
  );

  const fresh = structuredClone(input);
  fresh.baseline.lineup.push(extra.name);
  fresh.reviewedLineup.lineup.push({
    artistId: extra.id,
    artist: { name: extra.name, aliases: [] },
    billing: "LINEUP",
    status: "ANNOUNCED",
    position: 1,
  });
  assert.equal(
    replaySingleDocumentMigrationCase(fresh).recipe.lineupPlan.reason,
    "scopedLineupRosterChanged",
  );
  fresh.reviewedLineup.priorOrder = plan.scopedLineupOrder;
  assert.equal(replaySingleDocumentMigrationCase(fresh).recipe.lineupPlan.status, "noChanges");
  for (const damaged of [
    { ...plan.scopedLineupOrder, editionId: "foreign-edition" },
    { ...plan.scopedLineupOrder, sourceUrl: "https://foreign.example/lineup" },
    { ...plan.scopedLineupOrder, sourceOrder: [extra.id, extra.id] },
    { ...plan.scopedLineupOrder, canonicalOrder: [extra.id, retained.id] },
  ]) {
    fresh.reviewedLineup.priorOrder = damaged;
    assert.equal(
      replaySingleDocumentMigrationCase(fresh).recipe.lineupPlan.reason,
      "scopedLineupRosterChanged",
    );
  }
});

function scopedNoChangeFixture() {
  const input = scopedLineupCase(scopedArtists);
  const { identities, selection } = input.reviewedLineup;
  const roster = identities.map(({ id, name, aliases }, index) => ({
    artistId: id,
    artist: { name, aliases },
    billing: "LINEUP",
    status: "ANNOUNCED",
    position: index + 4,
  }));
  const globalArtists = input.artists;
  globalArtists[0].identityState = "UNRESOLVED";
  selection[0].identitySha256 = null;
  input.baseline.lineup = roster.map(({ artist }) => artist.name);
  input.reviewedLineup.lineup = roster;
  input.reviewedLineup.identities = identities.slice(1);
  const { recipe: replayed } = replaySingleDocumentMigrationCase(input);
  const { batch } = replayed.preview;
  const { lineup: observation } = replayed.replay.observations;
  const prepared = prepareLineupReview(batch, selection);
  assert.equal(prepared.status, "prepared");
  return { input, batch, observation, identities, selection, roster, globalArtists, prepared };
}

test("protected scoped no-change accepts only one full ordered bill of current ordinary members", () => {
  const { batch, observation, identities, selection, roster, globalArtists, prepared } =
    scopedNoChangeFixture();
  const policy = { scope: "scopedLineupNoChange", globalArtists };
  const plan = planLineupReview(
    prepared,
    roster.toReversed(),
    identities.slice(1),
    observation,
    policy,
  );
  assert.equal(plan.status, "planned");
  assert.deepEqual(plan.additions, []);
  assert.deepEqual(
    plan.resolved.batch.observations.map(({ value }) => value.identity.artistId),
    roster.map(({ artistId }) => artistId),
  );
  assert.equal(prepareLineupReview(batch, selection.slice(1)).reason, "intentMismatch");

  const blocked = { status: "blocked", reason: "scopedLineupNoChangeRequired" };
  for (const changedRoster of [
    roster.slice(0, 1),
    roster.map((row, i) => ({ ...row, position: 1 - i })),
    roster.map((row) => ({ ...row, position: 0 })),
    [{ ...roster[0], status: "CANCELLED" }, roster[1]],
    [{ ...roster[0], billing: "HEADLINER" }, roster[1]],
    [...roster, { ...roster[0], artistId: "another-announced-artist", position: 10 }],
  ]) {
    assert.deepEqual(
      planLineupReview(prepared, changedRoster, identities, observation, policy),
      blocked,
    );
  }

  // The added artist has a matching linked digest. That still cannot extend this profile.
  const fullyLinked = prepareLineupReview(
    batch,
    selection.map((entry, i) => ({ ...entry, identitySha256: identities[i].identitySha256 })),
  );
  assert.deepEqual(
    planLineupReview(fullyLinked, roster.slice(0, 1), identities, observation, policy),
    blocked,
  );

  const { interval: _interval, ...yearOnly } = observation;
  assert.deepEqual(planLineupReview(prepared, roster, identities, yearOnly, policy), {
    status: "blocked",
    reason: "unsupportedClaims",
  });
  assert.deepEqual(
    planLineupReview(
      prepared,
      roster,
      identities,
      { ...observation, interval: { ...observation.interval, cardCount: 1 } },
      policy,
    ),
    { status: "blocked", reason: "unsupportedClaims" },
  );
});

test("protected scoped no-change checks global alias ownership and identity state for every member", () => {
  const { batch, observation, identities, selection, roster, globalArtists, prepared } =
    scopedNoChangeFixture();
  const blocked = { status: "blocked", reason: "rosterIdentityNotEstablished" };
  const planFor = (entries) =>
    planLineupReview(prepared, roster, identities.slice(1), observation, {
      scope: "scopedLineupNoChange",
      globalArtists: entries,
    });
  assert.equal(
    planFor([{ ...globalArtists[0], identityState: "RETRYABLE" }, globalArtists[1]]).status,
    "planned",
  );
  assert.deepEqual(planFor(globalArtists.slice(1)), blocked);
  assert.deepEqual(
    planFor([{ ...globalArtists[0], identityState: "AMBIGUOUS" }, globalArtists[1]]),
    blocked,
  );
  assert.deepEqual(
    planFor([globalArtists[0], { ...globalArtists[1], identityState: undefined }]),
    blocked,
  );
  assert.deepEqual(
    planFor([
      ...globalArtists,
      {
        id: "artist-outside-frozen-roster",
        slug: "artist-outside-frozen-roster",
        name: "Other Artist",
        aliases: [selection[1].billingText],
        identityState: "LINKED",
      },
    ]),
    blocked,
  );
  const changedDigest = prepareLineupReview(batch, [
    selection[0],
    { ...selection[1], identitySha256: "f".repeat(64) },
  ]);
  assert.deepEqual(
    planLineupReview(changedDigest, roster, identities.slice(1), observation, {
      scope: "scopedLineupNoChange",
      globalArtists,
    }),
    { status: "blocked", reason: "artistIdentityChanged" },
  );
});

test("scoped lineup compares coherent drift separately from contradictory or wrong-edition cards", () => {
  const shifted = scopedLineupCase(
    scopedArtists.map(({ name }) => ({ name, date: "13 ● 14 ● 15 August" })),
  );
  const contradictory = scopedLineupCase([
    scopedArtists[0],
    { ...scopedArtists[1], date: "13 ● 14 ● 15 August" },
  ]);
  const wrongEdition = scopedLineupCase(scopedArtists);
  wrongEdition.captures[0].body = wrongEdition.captures[0].body
    .replace("Artistes 2027", "Artistes 2026")
    .replace("Lineup 2027", "Lineup 2026");
  const badFrozenEnd = scopedLineupCase(scopedArtists);
  badFrozenEnd.baseline.endDate = "2027-08-23";
  const missingFrozenEnd = scopedLineupCase(scopedArtists);
  delete missingFrozenEnd.baseline.endDate;
  const knownShift = { startDate: "2027-08-13", endDate: "2027-08-15" };

  for (const [input, observed, reason] of [
    [shifted, knownShift, "lineupEditionDatesMismatch"],
    [contradictory, null, "lineupEditionDatesUnproven"],
    [wrongEdition, null, "lineupEditionEvidenceUnproven"],
    [badFrozenEnd, scopedDates, "lineupEditionDatesMismatch"],
    [missingFrozenEnd, scopedDates, "frozenLineupEditionDatesUnavailable"],
  ]) {
    const report = reportSingleDocumentMigrationCase(input, revisions);
    assert.equal(report.recipeLineupDecision, "blocked");
    assert.deepEqual(report.lineupEdition.recipe, { observed, blocker: reason });
    assert.deepEqual(report.lineupEdition.legacy.observed, observed);
    assert.equal(report.lineupEdition.legacyPublicationEligible, false);
    assert.deepEqual(report.lineupEdition.downstreamWork, {
      legacy: "noEligiblePublication",
      recipe: "noEligiblePublication",
    });
    const replay = replaySingleDocumentMigrationCase(input);
    assert.deepEqual(replay.recipe.lineupPlan, { status: "blocked", reason });
    assert.equal(report.lineupEdition.legacyPolicyPublishable, replay.legacy.decision.publishable);
    const nativeEligibility = report.comparison.differences.find(
      ({ key }) => key === "publicationEligibility",
    );
    assert.equal(
      nativeEligibility.beforeDigest,
      migrationDigest(replay.legacy.decision.publishable),
    );
    assert.equal(nativeEligibility.afterDigest, migrationDigest("blocked"));
    const nativeReview = report.comparison.differences.find(({ key }) => key === "reviewReasons");
    const legacyReasons = migrationDigest(replay.legacy.decision.reviewReasons);
    assert.equal(nativeReview?.beforeDigest ?? legacyReasons, legacyReasons);
    assert.equal(nativeReview?.afterDigest ?? legacyReasons, migrationDigest([reason]));
  }
  const pin = (input) => ({ input, ...replaySingleDocumentMigrationCase(input).snapshot });
  const ledger = buildSingleDocumentMigrationLedger(
    { sourceId: shifted.sourceId, editionId: shifted.editionId, lane: "singleDocumentCatalogue" },
    revisions,
    {
      unchanged: pin(scopedLineupCase(scopedArtists.slice(0, 1))),
      changed: pin(scopedLineupCase(scopedArtists)),
      failure: pin(shifted),
    },
  );
  assert.deepEqual(
    ledger.cases.map(({ report }) => report.recipeLineupDecision),
    ["noChanges", "blocked", "blocked"],
  );
  assert.deepEqual(
    ledger.cases.map(({ blocker }) => blocker),
    ["unresolvedDifference", "unexpectedRecipeDecision", "unresolvedDifference"],
  );
});
