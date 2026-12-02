import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { extractHtmlFallbackCandidate } from "../lib/ingestion/adapters/html-fallback.ts";
import { extractJsonLdCandidate } from "../lib/ingestion/adapters/json-ld.ts";
import {
  previewAnnouncementRoster,
  reconcileRecipeObservations,
} from "../lib/ingestion/recipe-reconciliation.ts";

const context = {
  sourceId: "source-1",
  editionId: "edition-1",
  expectedYear: 2027,
  bindingRevisionId: "binding-3",
  recipeRevisionId: "recipe-5",
  engineVersion: "engine-1",
};

function collected(stepId, required = true) {
  return {
    stepId,
    outcome: "collected",
    required,
    capture: {
      captureId: `capture-${stepId}`,
      observedAt: "2026-12-02T12:00:00Z",
      documentSha256: "1".repeat(64),
    },
  };
}

function evidence(stepId, observedYears = [2027]) {
  return {
    stepId,
    section: "current",
    valueLocation: "value",
    editionLocation: "year",
    observedYears,
  };
}

function assertClaims(observations, steps = [collected("html")]) {
  return reconcileRecipeObservations({ version: 1, context, steps, observations });
}

function artist(
  n,
  { assertion = "announced", stepId = "html", billingClaim = "unspecified" } = {},
) {
  return {
    kind: "artist",
    assertion,
    value: {
      billingText: `Fixture Act ${n} feat. Guest`,
      identity: { status: "resolved", artistId: `artist-${n}` },
      billingClaim,
    },
    evidence: evidence(stepId),
  };
}

function roster() {
  return {
    kind: "rosterSnapshot",
    value: { memberBillingTexts: ["Fixture Act 1 feat. Guest"] },
    evidence: evidence("html"),
  };
}

const cancellation = { kind: "editionCancellation", value: {}, evidence: evidence("html") };

test("exact raw evidence survives validation independently of the normalized fact", () => {
  const rawValue = " \tFixture   Organizer\n";
  const observation = {
    kind: "organizer",
    value: { name: "Fixture Organizer" },
    evidence: { ...evidence("html"), rawValue },
  };
  const result = assertClaims([observation]);
  assert.deepEqual(result.supported, [[observation]]);
  assert.equal(result.batch.observations[0].evidence.rawValue, rawValue);
});

test("blank and oversized raw evidence are rejected before normalization", () => {
  for (const rawValue of ["", " \n", " ".repeat(500) + "example"]) {
    const observation = artist(1);
    observation.evidence.rawValue = rawValue;
    assert.throws(() => assertClaims([observation]), /rawValue/);
  }
});

test("eight announcements describe additions, not replacements, clears or completion", () => {
  const prior = Array.from({ length: 10 }, (_, n) => artist(n + 1));
  const announcement = Array.from({ length: 8 }, (_, n) => artist(n + 10));
  const result = assertClaims(announcement);
  const priorIds = prior.map(({ value }) => value.identity.artistId);
  for (const [claim] of result.supported) {
    assert.equal(claim.assertion, "announced");
    assert.equal(claim.value.billingClaim, "unspecified");
    assert.match(claim.value.billingText, / feat\. Guest$/);
  }
  const roster = Array.from({ length: 17 }, (_, n) => `artist-${n + 1}`);
  assert.deepEqual(previewAnnouncementRoster(priorIds, result), roster);
  assert.deepEqual(previewAnnouncementRoster(roster, result), roster);
  assert.deepEqual(result.review, []);
  assert.equal(result.requiredCollectionComplete, true);
});

test("an optional-only batch cannot claim complete required collection", () => {
  const failed = { stepId: "page2", outcome: "failed", required: false };
  assert.throws(() => assertClaims([], [failed]), /At least one required step/);
  assert.throws(
    () => assertClaims([roster()], [collected("html", false), failed]),
    /At least one required step/,
  );
});

test("incomplete required collection cannot certify a roster despite a collected claim", () => {
  const steps = [collected("html"), { stepId: "page2", outcome: "incomplete", required: true }];
  const result = assertClaims([roster(), artist(1)], steps);
  assert.equal(result.requiredCollectionComplete, false);
  assert.deepEqual(
    result.review.map(({ reason }) => reason),
    ["requiredCollectionIncomplete"],
  );
  assert.deepEqual(result.supported, [[artist(1)]]);
});

test("optional collection failure does not invalidate an independent organizer observation", () => {
  const organizer = {
    kind: "organizer",
    value: { name: "Fixture Organizer" },
    evidence: evidence("html"),
  };
  const failed = { stepId: "stock", outcome: "failed", required: false };
  const result = assertClaims([organizer], [collected("html"), failed]);
  assert.equal(result.requiredCollectionComplete, true);
  assert.deepEqual(result.supported, [[organizer]]);
  assert.deepEqual(result.batch.steps[1], failed);
});

test("multistep claims retain the producing document without borrowing discovery evidence", () => {
  const organizer = {
    kind: "organizer",
    value: { name: "Fixture Organizer" },
    evidence: evidence("about"),
  };
  const entry = collected("entry");
  const about = collected("about");
  const result = assertClaims([organizer], [entry, about]);
  assert.deepEqual(result.batch.steps, [entry, about]);
  assert.deepEqual(result.supported, [[organizer]]);
  assert.deepEqual(result.review, []);
  assert.throws(() => assertClaims([organizer], [entry]));
});

test("absent, archived and mixed edition proof cannot borrow expected or neighboring evidence", () => {
  const items = [[], [2026], [2026, 2027], [2027]].map((years, n) => ({
    ...artist(n),
    evidence: { ...evidence("html", years), section: `section-${n}` },
  }));
  const result = assertClaims(items);
  assert.deepEqual(result.supported, [[items[3]]]);
  assert.deepEqual(
    result.review,
    items.slice(0, 3).map((item) => ({
      reason: "editionUnproven",
      observations: [item],
    })),
  );
});

test("equivalent HTML and JSON-LD retain both evidence records for a canonical artist", () => {
  const observations = [artist(1), artist(1, { stepId: "json-ld" })];
  const steps = [collected("html"), collected("json-ld")];
  const forward = assertClaims(observations, steps);
  const reverse = assertClaims(observations.toReversed(), steps);
  assert.deepEqual(forward.supported, [observations]);
  assert.deepEqual(reverse.supported, [observations.toReversed()]);
  assert.deepEqual(forward.review, []);
});

test("paired HTML and linked JSON-LD capture fixtures retain distinct lineup evidence", () => {
  const name = "Fixture Act feat. Guest";
  const startDate = "2027-07-01";
  const html = `
    <meta property="event:start_time" content="${startDate}">
    <div class="lineup-artist">${name}</div>
    <a href="/schedule">Schedule</a>`;
  const structured = `<script type="application/ld+json">${JSON.stringify({
    "@type": "MusicEvent",
    startDate,
    performer: [{ name }],
  })}</script>`;
  const steps = [collected("entry"), collected("structured")];
  const source = {
    festivalSlug: "fixture-fest",
    refreshPolicy: "daily",
    enabled: true,
    editionYear: context.expectedYear,
  };
  const observations = [
    {
      body: html,
      parse: extractHtmlFallbackCandidate,
      path: "/lineup",
      strategy: "html_fallback",
      valueLocation: ".lineup-artist",
      editionLocation: 'meta[property="event:start_time"]',
    },
    {
      body: structured,
      parse: extractJsonLdCandidate,
      path: "/schedule",
      strategy: "json_ld_event",
      valueLocation: "performer[0].name",
      editionLocation: "startDate",
    },
  ].map(({ body, parse, path, strategy, valueLocation, editionLocation }, index) => {
    const { stepId, capture } = steps[index];
    capture.documentSha256 = createHash("sha256").update(body).digest("hex");
    const result = parse(
      body,
      {
        ...source,
        url: "https://festival.example" + path,
        strategies: [strategy],
      },
      capture.observedAt,
    );
    assert.deepEqual(result.lineup, [name]);
    assert.deepEqual(result.observedEditionYears, [2027]);
    // These locators and the identity mapping are fixture-owned, not inferred from a legacy candidate.
    const claim = artist(1, { stepId });
    return {
      ...claim,
      value: { ...claim.value, billingText: result.lineup[0] },
      evidence: {
        ...evidence(stepId, result.observedEditionYears),
        valueLocation,
        editionLocation,
        rawValue: result.lineup[0],
      },
    };
  });

  assert.notEqual(steps[0].capture.documentSha256, steps[1].capture.documentSha256);
  const paired = assertClaims(observations, steps);
  assert.deepEqual(paired.batch.steps, steps);
  assert.deepEqual(paired.supported, [observations]);
  assert.deepEqual(paired.review, []);

  const independentlySupported = assertClaims(observations.slice(0, 1), [
    steps[0],
    { stepId: "structured", outcome: "failed", required: false },
  ]);
  assert.equal(independentlySupported.requiredCollectionComplete, true);
  assert.deepEqual(independentlySupported.supported, [observations.slice(0, 1)]);
});

test("one capture identity cannot claim contradictory hashes or acquisition times", () => {
  const html = collected("html");
  const structured = { ...html, stepId: "json-ld" };
  assert.deepEqual(assertClaims([], [html, structured]).batch.steps, [html, structured]);
  for (const mismatch of [
    { documentSha256: "2".repeat(64) },
    { observedAt: "2026-12-02T12:05:00Z" },
  ]) {
    assert.throws(
      () => assertClaims([], [html, { ...structured, capture: { ...html.capture, ...mismatch } }]),
      /Conflicting metadata for capture ID/,
    );
  }
});

test("alternative venues and prices stay separate, regardless of extraction order", () => {
  const venue = {
    kind: "venue",
    value: { name: "Fixture Hall", address: "Old" },
    evidence: evidence("html"),
  };
  const alternative = {
    ...venue,
    value: { name: "Fixture Hall", coordinates: { latitude: 0, longitude: 0 } },
    evidence: evidence("json-ld"),
  };
  const offer = {
    kind: "offer",
    value: {
      namespace: "fixture",
      productId: "pass",
      scope: "ordinaryAdmission",
      price: { amountMinor: 1200, currency: "EUR" },
    },
    evidence: evidence("html"),
  };
  const alternativeOffer = {
    ...offer,
    value: { ...offer.value, price: { amountMinor: 1300, currency: "GBP" } },
    evidence: evidence("json-ld"),
  };
  for (const observations of [
    [venue, alternative, offer, alternativeOffer],
    [alternative, venue, alternativeOffer, offer],
  ]) {
    const result = assertClaims(observations, [collected("html"), collected("json-ld")]);
    assert.deepEqual(result.supported, []);
    assert.deepEqual(result.review, [
      { reason: "competingValues", observations: observations.slice(0, 2) },
      { reason: "competingValues", observations: observations.slice(2) },
    ]);
  }
});

test("signed zero coordinates corroborate without rewriting venue observations", () => {
  const venue = {
    kind: "venue",
    value: {
      name: "Fixture Hall",
      address: "Fixture Road",
      coordinates: { latitude: 0, longitude: 0 },
    },
    evidence: evidence("html"),
  };
  const organizer = {
    kind: "organizer",
    value: { name: "Fixture Organizer" },
    evidence: evidence("html"),
  };
  const steps = [collected("html"), collected("json-ld")];
  const claim = (value) => ({ ...venue, value, evidence: evidence("json-ld") });
  for (const [coordinates, supported] of [
    [{ latitude: -0, longitude: 0 }, true],
    [{ latitude: 0, longitude: -0 }, true],
    [{ latitude: 1, longitude: -0 }, false],
    [{ latitude: -0, longitude: 1 }, false],
  ]) {
    const alternative = claim({ ...venue.value, coordinates });
    for (const claims of [
      [venue, alternative],
      [alternative, venue],
    ]) {
      const result = assertClaims([...claims, organizer], steps);
      assert.deepEqual(result.supported, supported ? [claims, [organizer]] : [[organizer]]);
      assert.deepEqual(
        result.review,
        supported ? [] : [{ reason: "competingValues", observations: claims }],
      );
    }
  }

  for (const difference of [
    { name: "Other Hall" },
    { address: "Other Road" },
    { address: undefined },
    { coordinates: undefined },
  ]) {
    const alternative = claim({ ...venue.value, ...difference });
    for (const claims of [
      [venue, alternative],
      [alternative, venue],
    ]) {
      const result = assertClaims([...claims, organizer], steps);
      assert.deepEqual(result.supported, [[organizer]]);
      assert.deepEqual(result.review, [{ reason: "competingValues", observations: claims }]);
    }
  }
});

test("homonyms, snapshot claims, withdrawals and cancellations remain review-only", () => {
  const ambiguous = artist(2);
  ambiguous.value.identity = { status: "ambiguous", candidateIds: ["same-name-1", "same-name-2"] };
  const result = assertClaims([
    ambiguous,
    roster(),
    artist(1, { assertion: "withdrawn" }),
    cancellation,
  ]);
  assert.deepEqual(result.supported, []);
  assert.deepEqual(
    result.review.map(({ reason }) => reason),
    ["artistUnresolved", "rosterReview", "withdrawalReview", "cancellationReview"],
  );
});

test("competing identity claims for the same billing remain together in review", () => {
  const resolved = artist(1);
  resolved.value.billingText = "Café & Guest";
  const unrelated = artist(3);
  const steps = [collected("html"), collected("json")];
  const alternatives = [
    { status: "resolved", artistId: "artist-2" },
    { status: "ambiguous", candidateIds: ["artist-1", "artist-2"] },
    { status: "unresolved" },
  ];
  for (const identity of alternatives) {
    const competing = artist(2, { stepId: "json" });
    competing.value.billingText = "CAFE\u0301  & Guest";
    competing.value.identity = identity;
    for (const pair of [
      [resolved, competing],
      [competing, resolved],
    ]) {
      const result = assertClaims([...pair, unrelated], steps);
      assert.deepEqual(result.supported, [[unrelated]]);
      assert.deepEqual(result.review, [{ reason: "competingArtistIdentity", observations: pair }]);
      assert.deepEqual(previewAnnouncementRoster(["retained"], result), ["retained", "artist-3"]);
    }
  }
});

test("wrong-edition identity evidence does not block a proven artist announcement", () => {
  const resolved = artist(1);
  const archive = artist(2, { stepId: "json" });
  archive.value.billingText = resolved.value.billingText;
  archive.evidence.observedYears = [2026];
  const result = assertClaims([archive, resolved], [collected("html"), collected("json")]);
  assert.deepEqual(result.supported, [[resolved]]);
  assert.deepEqual(result.review, [{ reason: "editionUnproven", observations: [archive] }]);
});

test("billing uncertainty cannot release an alternate billing with a competing withdrawal", () => {
  const withdrawn = artist(1, { assertion: "withdrawn" });
  const uncertain = artist(1, { stepId: "json" });
  uncertain.value.identity = { status: "unresolved" };
  const alternate = artist(1, { stepId: "json" });
  alternate.value.billingText = "Fixture Act!";
  const unrelated = artist(2);
  const steps = [collected("html"), collected("json")];
  const baseline = assertClaims([withdrawn, alternate, unrelated], steps);
  assert.deepEqual(previewAnnouncementRoster([], baseline), ["artist-2"]);

  const claims = [withdrawn, uncertain, alternate];
  for (const observations of [claims, claims.toReversed()]) {
    const result = assertClaims([...observations, unrelated], steps);
    assert.deepEqual(previewAnnouncementRoster([], result), ["artist-2"]);
    assert.deepEqual(result.review, [{ reason: "competingArtistIdentity", observations }]);
  }
});

test("overlapping identity conflicts form one case without using ambiguous candidates as links", () => {
  const first = artist(1);
  const bridgeA = artist(2);
  bridgeA.value.billingText = first.value.billingText;
  const bridgeB = artist(2);
  const third = artist(3);
  third.value.billingText = bridgeB.value.billingText;
  const alias = artist(3);
  const ambiguous = artist(1);
  ambiguous.value.identity = { status: "ambiguous", candidateIds: ["artist-1", "artist-4"] };
  const unrelated = artist(4);

  const claims = [first, bridgeA, bridgeB, third, alias, ambiguous];
  for (const observations of [claims, claims.toReversed()]) {
    const result = assertClaims([...observations, unrelated]);
    assert.deepEqual(previewAnnouncementRoster([], result), ["artist-4"]);
    assert.deepEqual(result.review, [{ reason: "competingArtistIdentity", observations }]);
  }
});

test("withdrawal versus announcement and competing billing claims do not pick a winner", () => {
  const observations = [
    artist(1),
    artist(1, { assertion: "withdrawn" }),
    artist(2, { billingClaim: "headliner" }),
    artist(2, { billingClaim: "support" }),
  ];
  const result = assertClaims(observations);
  assert.deepEqual(result.supported, []);
  assert.deepEqual(
    result.review.map(({ reason }) => reason),
    ["competingValues", "competingValues"],
  );
});

test("date claims must match the pinned edition, including the New Year rollover rule", () => {
  const cases = [
    ["2026-06-01", "2026-06-03", false],
    ["2027-06-01", "2027-06-03", true],
    ["2027-12-30", "2028-01-02", true],
    ["2027-12-30", "2028-02-02", false],
  ];
  for (const [startDate, endDate, valid] of cases) {
    const dates = {
      kind: "dates",
      value: { startDate, endDate, timeZone: "Europe/Berlin" },
      evidence: evidence("html"),
    };
    const result = assertClaims([dates, artist(1)]);
    assert.deepEqual(result.supported, valid ? [[dates], [artist(1)]] : [[artist(1)]]);
    assert.deepEqual(
      result.review,
      valid ? [] : [{ reason: "datesOutsideEdition", observations: [dates] }],
    );
  }
});

test("contradictory date values keep the entire date group with its evidence in review", () => {
  const dates = {
    kind: "dates",
    value: { startDate: "2027-12-30", endDate: "2028-01-02", timeZone: "Europe/Berlin" },
    evidence: evidence("html"),
  };
  const archived = {
    ...dates,
    value: { ...dates.value, startDate: "2026-12-30", endDate: "2027-01-02" },
    evidence: evidence("json-ld"),
  };
  for (const claims of [
    [dates, archived],
    [archived, dates],
  ]) {
    const result = assertClaims(claims, [collected("html"), collected("json-ld")]);
    assert.deepEqual(result.supported, []);
    assert.deepEqual(result.review, [{ reason: "datesOutsideEdition", observations: claims }]);
  }
});

test("equal date intervals group timezone aliases and case variants without rewriting evidence", () => {
  const dates = {
    kind: "dates",
    value: { startDate: "2027-01-08", endDate: "2027-01-10", timeZone: "Europe/London" },
    evidence: evidence("html"),
  };
  const steps = [collected("html"), collected("json-ld")];
  const claim = (value, years = [2027]) => ({
    ...dates,
    value: { ...dates.value, ...value },
    evidence: evidence("json-ld", years),
  });
  const orders = (other) => [
    [dates, other],
    [other, dates],
  ];
  for (const zone of ["Europe/Belfast", "europe/london"]) {
    for (const claims of orders(claim({ timeZone: zone }))) {
      const result = assertClaims(claims, steps);
      assert.deepEqual(result.supported, [claims]);
      assert.deepEqual(result.review, []);
    }
  }

  for (const value of [
    { timeZone: "UTC" }, // Same local offset in January, but a different zone.
    { timeZone: "Europe/Belfast", endDate: "2027-01-11" },
  ]) {
    for (const claims of orders(claim(value))) {
      const result = assertClaims(claims, steps);
      assert.deepEqual(result.supported, []);
      assert.deepEqual(result.review, [{ reason: "competingValues", observations: claims }]);
    }
  }

  const archived = claim({ timeZone: "Europe/Belfast" }, [2026]);
  const result = assertClaims([archived, dates], steps);
  assert.deepEqual(result.supported, [[dates]]);
  assert.deepEqual(result.review, [{ reason: "editionUnproven", observations: [archived] }]);
});

test("strict input rejects detached evidence, duplicate steps, split groups and trust overrides", () => {
  assert.throws(() => assertClaims([artist(1, { stepId: "absent" })]), /collected capture/);
  assert.throws(
    () => assertClaims([], [collected("html"), collected("html")]),
    /Duplicate step ID/,
  );
  assert.throws(() => assertClaims([{ ...artist(1), publishable: true }]), /Unrecognized key/);
  assert.throws(
    () =>
      assertClaims([
        {
          kind: "dates",
          value: { startDate: "2027-06-03", endDate: "2027-06-01", timeZone: "Europe/Berlin" },
          evidence: evidence("html"),
        },
      ]),
    /End date precedes start date/,
  );
  assert.throws(
    () =>
      assertClaims([
        {
          kind: "offer",
          value: {
            namespace: "fixture",
            productId: "pass",
            scope: "ordinaryAdmission",
            price: { amountMinor: 0 },
          },
          evidence: evidence("html"),
        },
      ]),
    /currency/,
  );
});

function productStock(productId, stock, scope = "ordinaryAdmission", stepId = "stock") {
  return {
    kind: "productStock",
    value: { namespace: "fixture-seller", productId, scope, stock },
    evidence: evidence(stepId),
  };
}

test("independent seller stock describes individual products and survives an optional lineup failure", () => {
  const ordinary = productStock("weekend-pass", "available");
  const ancillary = productStock("parking", "soldOut", "ancillary");
  const steps = [collected("stock"), { stepId: "lineup", outcome: "failed", required: false }];
  const result = assertClaims([ordinary, ancillary], steps);
  assert.deepEqual(result.supported, [[ordinary], [ancillary]]);
  assert.deepEqual(result.review, []);
  assert.equal(result.requiredCollectionComplete, true);
  assert.deepEqual(previewAnnouncementRoster(["existing-artist"], result), ["existing-artist"]);

  const failedSeller = assertClaims(
    [artist(1)],
    [collected("html"), { stepId: "stock", outcome: "failed", required: false }],
  );
  assert.deepEqual(failedSeller.supported, [[artist(1)]]);
  assert.throws(() => assertClaims([ordinary], failedSeller.batch.steps), /collected capture/);
});

test("stock and offer price keep independent proof, including when stock reports conflict", () => {
  const available = productStock("weekend-pass", "available");
  const soldOut = productStock("weekend-pass", "soldOut", "ordinaryAdmission", "second-stock");
  const { namespace, productId, scope } = available.value;
  const offer = {
    kind: "offer",
    value: { namespace, productId, scope, price: { amountMinor: 1200, currency: "EUR" } },
    evidence: evidence("offer"),
  };
  const steps = [collected("stock"), collected("second-stock"), collected("offer")];
  const independent = assertClaims([available, offer], steps);
  assert.deepEqual(independent.supported, [[available], [offer]]);
  for (const claims of [
    [available, soldOut],
    [soldOut, available],
  ]) {
    const result = assertClaims([...claims, offer], steps);
    assert.deepEqual(result.review, [{ reason: "competingValues", observations: claims }]);
    assert.deepEqual(result.supported, [[offer]]);
  }
});

test("incompatible admission scope puts every claim for the affected product into review", () => {
  const ordinary = productStock("weekend-pass", "available");
  const { namespace, productId } = ordinary.value;
  const offer = {
    kind: "offer",
    value: {
      namespace,
      productId,
      scope: "ancillary",
      price: { amountMinor: 1200, currency: "EUR" },
    },
    evidence: evidence("offer"),
  };
  for (const claims of [
    [ordinary, offer],
    [offer, ordinary],
  ]) {
    const result = assertClaims(
      [...claims, artist(1)],
      [collected("stock"), collected("offer"), collected("html")],
    );
    assert.deepEqual(result.supported, [[artist(1)]]);
    assert.deepEqual(result.review, [{ reason: "competingProductScope", observations: claims }]);
  }
});

test("conflicting years for the same capture, section and locator hold all associated claims", () => {
  const entry = collected("entry");
  const about = { ...collected("about"), capture: entry.capture };
  const current = {
    kind: "organizer",
    value: { name: "Fixture Organizer" },
    evidence: evidence("entry"),
  };
  const archived = { ...current, evidence: evidence("about", [2026]) };
  for (const claims of [
    [current, archived],
    [archived, current],
  ]) {
    const result = assertClaims(claims, [entry, about]);
    assert.deepEqual(result.supported, []);
    assert.deepEqual(result.review, [{ reason: "competingEditionProof", observations: claims }]);
  }

  for (const [otherStep, otherEvidence] of [
    [collected("about"), archived.evidence],
    [about, { ...archived.evidence, section: "archive" }],
    [about, { ...archived.evidence, editionLocation: "otherYear" }],
  ]) {
    const result = assertClaims(
      [current, { ...archived, evidence: otherEvidence }],
      [entry, otherStep],
    );
    assert.deepEqual(result.supported, [[current]]);
    assert.equal(result.review[0].reason, "editionUnproven");
  }

  const same = { ...current, evidence: evidence("about", [2027, 2027]) };
  assert.deepEqual(assertClaims([current, same], [entry, about]).supported, [[current, same]]);
  const unobserved = { ...current, evidence: evidence("about", []) };
  assert.deepEqual(assertClaims([current, unobserved], [entry, about]).supported, [[current]]);
});

test("offer facts require observed price or on-sale time; product identity and stock are separate", () => {
  const stock = productStock("weekend-pass", "available", "ordinaryAdmission", "html");
  const { namespace, productId, scope } = stock.value;
  const offer = {
    kind: "offer",
    value: { namespace, productId, scope },
    evidence: evidence("html"),
  };
  assert.throws(
    () => assertClaims([offer, stock]),
    /Offer requires observed price or on-sale time/,
  );
  assert.deepEqual(assertClaims([stock]).supported, [[stock]]);
  for (const details of [
    { price: { amountMinor: 0, currency: "EUR" } },
    { onSaleAt: "2027-01-03T10:00:00+01:00" },
  ]) {
    const observed = { ...offer, value: { ...offer.value, ...details } };
    assert.deepEqual(assertClaims([observed, stock]).supported, [[observed], [stock]]);
  }
});

const offerClaim = (details, stepId = "html", observedYears = [2027]) => ({
  kind: "offer",
  value: {
    namespace: "fixture-seller",
    productId: "weekend-pass",
    scope: "ordinaryAdmission",
    ...details,
  },
  evidence: evidence(stepId, observedYears),
});

test("overlapping offer claims retain original evidence without filling missing facts", () => {
  const price = { amountMinor: 1200, currency: "EUR" };
  const onSaleAt = "2027-01-03T10:00:00Z";
  const combined = offerClaim({ price, onSaleAt }, "combined");
  const steps = [collected("html"), collected("combined")];
  for (const details of [{ price }, { onSaleAt }]) {
    const partial = offerClaim(details);
    for (const claims of [
      [combined, partial],
      [partial, combined],
    ]) {
      const result = assertClaims(claims, steps);
      assert.deepEqual(result.supported, [claims]);
      assert.deepEqual(result.review, []);
    }
  }
});

test("sale-time comparison uses the exact instant and retains the original timestamps", () => {
  const utc = offerClaim({ onSaleAt: "2027-01-03T23:15:00.123400Z" });
  const offset = offerClaim({ onSaleAt: "2027-01-04T00:15:00.1234+01:00" }, "offset");
  const steps = [collected("html"), collected("offset")];
  for (const claims of [
    [utc, offset],
    [offset, utc],
  ]) {
    assert.deepEqual(assertClaims(claims, steps).supported, [claims]);
  }
  const different = offerClaim({ onSaleAt: "2027-01-04T00:15:00.1235+01:00" }, "offset");
  assert.deepEqual(assertClaims([utc, different], steps).review, [
    { reason: "competingValues", observations: [utc, different] },
  ]);
});

test("missing offer fields do not mask conflicts or bridge disjoint claims", () => {
  const price = { amountMinor: 1200, currency: "EUR" };
  const onSaleAt = "2027-01-03T10:00:00Z";
  const a = offerClaim({ price });
  const b = offerClaim({ price, onSaleAt }, "second");
  const otherTime = offerClaim({ price, onSaleAt: "2027-01-03T11:00:00Z" }, "third");
  const otherCurrency = offerClaim({ price: { ...price, currency: "GBP" }, onSaleAt }, "third");
  const timeOnly = offerClaim({ onSaleAt }, "third");
  const steps = [collected("html"), collected("second"), collected("third")];
  for (const c of [otherTime, otherCurrency, timeOnly]) {
    for (const claims of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ]) {
      const result = assertClaims(claims, steps);
      assert.deepEqual(result.supported, []);
      assert.deepEqual(result.review, [{ reason: "competingValues", observations: claims }]);
    }
  }
  const archive = offerClaim({ price, onSaleAt }, "second", [2026]);
  const result = assertClaims([a, archive], steps);
  assert.deepEqual(result.supported, [[a]]);
  assert.deepEqual(result.review, [{ reason: "editionUnproven", observations: [archive] }]);
});

test("equivalent zero prices retain both observations without ignoring currency or amount", () => {
  const ordinary = offerClaim({ price: { amountMinor: 0, currency: "EUR" } });
  const signed = offerClaim({ price: { amountMinor: -0, currency: "EUR" } }, "other");
  const steps = [collected("html"), collected("other")];
  for (const claims of [
    [ordinary, signed],
    [signed, ordinary],
  ]) {
    const result = assertClaims(claims, steps);
    assert.deepEqual(result.supported, [claims]);
    assert.deepEqual(result.review, []);
  }
  for (const price of [
    { amountMinor: 0, currency: "GBP" },
    { amountMinor: 1, currency: "EUR" },
  ]) {
    const other = offerClaim({ price }, "other");
    const result = assertClaims([signed, ordinary, other], steps);
    assert.deepEqual(result.supported, []);
    assert.deepEqual(result.review, [
      { reason: "competingValues", observations: [signed, ordinary, other] },
    ]);
  }
});

test("ambiguous artist identity requires distinct canonical candidates", () => {
  const claim = artist(1);
  claim.value.identity = {
    status: "ambiguous",
    candidateIds: ["artist-1", "artist-2", "artist-1"],
  };
  assert.throws(() => assertClaims([claim]), /Duplicate ambiguous artist candidate ID/);

  claim.value.identity.candidateIds = ["artist-2", "artist-1"];
  const result = assertClaims([claim]);
  assert.deepEqual(result.supported, []);
  assert.deepEqual(result.review, [{ reason: "artistUnresolved", observations: [claim] }]);
});
