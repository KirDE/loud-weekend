import assert from "node:assert/strict";
import { test } from "node:test";
import {
  observeNovarockCollectedStock,
  observeNovarockSealedStock,
  readNovarockEditionProof,
  proveNovarockCollectedEdition,
} from "../lib/ingestion/adapters/novarock-recipe-evidence.ts";
import { replaySingleDocumentMigrationCase } from "../lib/ingestion/recipe-migration-case.ts";
import { replayNovarockMigrationCase } from "../lib/ingestion/recipe-migration-novarock.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import {
  prepareRecipeCaptureSet,
  replaySealedRecipe,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

import {
  decisionFixture,
  fixedEditionRecipe,
  frozenArtists,
  input,
  lineup,
  mutateDocument,
  responses,
  tickets,
} from "./support/novarock-migration-fixture.mjs";

test("real pages match the ordinary-pass decision and retain explicit billing evidence", async () => {
  const result = await replayNovarockMigrationCase(input);
  assert.deepEqual(result, await replayNovarockMigrationCase(structuredClone(input)));
  assert.deepEqual(result.legacy.requests, [lineup, tickets]);
  assert.deepEqual(result.recipe.requests, [lineup, tickets]);
  assert.equal(result.legacy.extraction.ticketStatus, "available");
  assert.deepEqual(
    result.recipe.manifest.documents.map((doc) => doc.sha256),
    responses.map((response) => response.expectedSha256),
  );
  assert.equal(result.recipe.preview.steps[1].outcome, "collected");
  assert.equal(result.recipe.preview.requiredCollectionComplete, true);
  assert.equal(result.recipe.stock.status, "available");
  assert.equal(result.recipe.stock.product, "Festivalpass 2027");
  assert.equal(result.recipe.stock.currency, "EUR");
  assert.equal(result.recipe.stock.price, "279.99");
  assert.equal(result.recipe.stock.evidence.documentSha256, responses[1].expectedSha256);
  const ticketReview = result.recipe.ticketReview;
  assert.equal(ticketReview.requiredCollectionComplete, true);
  assert.deepEqual(ticketReview.review, []);
  const [stockClaim] = ticketReview.supported.flat();
  assert.equal(stockClaim.kind, "productStock");
  assert.deepEqual(stockClaim.value, {
    namespace: "nova-rock",
    productId: "festivalpass-2027",
    scope: "ordinaryAdmission",
    stock: "available",
  });
  assert.equal(stockClaim.evidence.stepId, "tickets");
  assert.deepEqual(stockClaim.evidence.observedYears, [2027]);
  assert.match(stockClaim.evidence.valueLocation, /ticketCard.*ticketCard__offer/);
  const proof = ticketReview.batch.steps.find(
    ({ stepId }) => stepId === stockClaim.evidence.stepId,
  );
  assert.equal(proof.capture.documentSha256, responses[1].expectedSha256);
  assert.equal(proof.capture.observedAt, input.observedAt);
  assert.equal(
    proof.capture.captureId,
    result.recipe.review.batch.steps.find(({ stepId }) => stepId === "tickets").capture.captureId,
  );
  assert.equal(
    result.recipe.review.batch.observations.some(({ kind }) => kind === "productStock"),
    false,
  );
  assert.equal(result.ticketComparison.outcome, "matchingStockDecision");
  assert.deepEqual(result.ticketComparison.recipeChanges, result.ticketComparison.legacyChanges);
  assert.ok(result.ticketComparison.recipeChanges.some(({ field }) => field === "ticketStatus"));
  const headliner = result.billingComparison.recipe.find(
    ({ artistId }) => artistId === "fixture-headliner",
  );
  assert.equal(headliner.billing, "headliner");
  assert.equal(result.billingComparison.outcome, "different");
  const support = result.billingComparison.recipe.find(({ label }) => label === "Static X");
  assert.equal(support.billing, "support");
  assert.equal(support.artistId, null);
  assert.equal(
    result.billingComparison.legacy.find(({ label }) => label === "Static-X").artistId,
    "fixture-support",
  );
  assert.ok(result.recipe.preview.observations.lineup.value.includes("Static X"));
  assert.ok(
    result.recipe.review.batch.observations.every(
      ({ value }) => value.billingClaim === "unspecified",
    ),
  );
  assert.ok(result.legacy.extraction.lineup.includes("Static-X"));
  assert.equal(result.migrationStatus, "blocked");
});

test("ticket proof cannot substitute issuer, edition, replay receipt or document bytes", () => {
  const capture = {
    url: tickets,
    body: responses[1].body,
    format: "html",
    observedAt: input.observedAt,
  };
  const receipt = {
    url: tickets,
    observedAt: capture.observedAt,
    documentSha256: responses[1].expectedSha256,
    stepId: "tickets",
  };
  const read = ({ source = input.source, year = 2027, doc = capture, proof = receipt } = {}) =>
    observeNovarockSealedStock(source, year, doc, proof);
  assert.equal(read().claim.value.stock, "available");
  assert.equal(read({ source: { ...input.source, url: "https://example.test/lineup/" } }), null);
  assert.equal(read({ year: 2026 }), null);
  assert.equal(read({ doc: { ...capture, body: capture.body + "\n" } }), null);
  assert.equal(read({ proof: { ...receipt, url: lineup } }), null);
  assert.equal(read({ proof: { ...receipt, observedAt: "2026-10-10T14:00:00.000Z" } }), null);
  assert.equal(read({ doc: { ...capture, format: "json" } }), null);
});

test("unmodified Nova Rock responses do not prove the edition with ordinary readers", () => {
  // Isolate each saved document so a lineup failure cannot hide the ticket result.
  for (const [response, selectors] of [
    [responses[0], ["h1"]],
    [responses[1], ["h1", ".ticketCard__title"]],
  ]) {
    assert.equal(sha256Text(response.body), response.expectedSha256);
    const entryPath = new URL(response.url).pathname;
    const binding = { ...input.binding, entryPath, documentPaths: [entryPath] };
    const captures = [
      {
        url: response.url,
        format: "html",
        body: response.body,
        observedAt: input.observedAt,
      },
    ];
    for (const edition of [
      ...selectors.map((selector) => ({ kind: "html", selector })),
      { kind: "jsonLd", path: ["startDate"] },
    ]) {
      const recipe = {
        ...input.recipe,
        steps: [
          {
            id: "page",
            access: { kind: "entry" },
            format: "html",
            edition,
            fields: { lineup: { kind: "html", selector: "h1" } },
          },
        ],
      };
      validateRecipeDraft(binding, recipe);
      const sealed = prepareRecipeCaptureSet(binding, recipe, captures, input.expiresAt);
      const replay = replaySealedRecipe(
        binding,
        recipe,
        sealed.sha256,
        sealed.manifest,
        captures,
        input.replayAt,
      );
      assert.equal(replay.status, "replayed");
      assert.equal(replay.preview.requiredCollectionComplete, false);
      assert.equal(replay.preview.steps[0].reason, "editionEvidence");
    }
  }
});

test("the operational fixed reader replays only the required official two-document graph", () => {
  const { binding, recipe } = validateRecipeDraft(input.binding, fixedEditionRecipe);
  const captures = responses.map(({ url, body }) => ({
    url,
    body,
    format: "html",
    observedAt: input.observedAt,
  }));
  function replay(documents, pair = { binding, recipe }) {
    const sealed = prepareRecipeCaptureSet(pair.binding, pair.recipe, documents, input.expiresAt);
    return replaySealedRecipe(
      pair.binding,
      pair.recipe,
      sealed.sha256,
      sealed.manifest,
      documents,
      input.replayAt,
    );
  }
  const exact = replay(captures);
  assert.equal(exact.status, "replayed");
  assert.equal(exact.preview.requiredCollectionComplete, true);
  assert.deepEqual(
    exact.preview.documents.map(({ documentSha256 }) => documentSha256),
    responses.map(({ expectedSha256 }) => expectedSha256),
  );
  assert.equal(exact.preview.steps[1].discovery.targetUrl, tickets);
  assert.ok(exact.preview.observations.lineup.value.includes("Die Toten Hosen"));
  assert.equal(
    exact.preview.observations.lineup.editionProof.editionReader.kind,
    "novarock-edition-v1",
  );
  for (const [index, title] of [
    [0, "Line-Up"],
    [1, "Festivalpass"],
  ]) {
    const wrongYear = captures.map((capture, i) =>
      i === index
        ? {
            ...capture,
            body: capture.body.replace(
              new RegExp(`(<h[13]\\b[^>]*>\\s*)${title} 2027(\\s*</h[13]>)`),
              `$1${title} 2026$2`,
            ),
          }
        : capture,
    );
    assert.notEqual(wrongYear[index].body, captures[index].body);
    const rejected = replay(wrongYear);
    assert.equal(rejected.status, "replayed");
    assert.equal(rejected.preview.requiredCollectionComplete, false);
    assert.equal(rejected.preview.steps[index].reason, "editionEvidence");
  }
  assert.throws(
    () => validateRecipeDraft({ ...binding, origin: "https://example.test" }, recipe),
    /official two-document/,
  );
  const optional = structuredClone(recipe);
  optional.steps[1].required = false;
  assert.throws(() => validateRecipeDraft(binding, optional), /official two-document/);
  const drift = structuredClone(recipe);
  drift.steps[1].edition = { kind: "html", selector: "h1" };
  assert.throws(() => validateRecipeDraft(binding, drift), /official two-document/);
  assert.throws(() => validateRecipeDraft(input.binding, input.recipe), /offline parity only/);
});

test("fixed Nova Rock edition proof rejects wrong, duplicate or hidden official headings", () => {
  for (const [response, heading] of [
    [responses[0], "Line-Up 2027"],
    [responses[1], "Festivalpass 2027"],
  ]) {
    const capture = {
      url: response.url,
      body: response.body,
      format: "html",
      observedAt: input.observedAt,
    };
    const proof = readNovarockEditionProof(input.source, capture);
    assert.equal(proof.contract, "novarock-edition-v1");
    assert.equal(proof.year, 2027);
    assert.equal(proof.documentSha256, response.expectedSha256);
    assert.equal(readNovarockEditionProof({ ...input.source, editionYear: 2026 }, capture), null);
    const pattern = new RegExp(`(<h[13]\\b[^>]*>)(\\s*${heading}\\s*)(</h[13]>)`);
    for (const replacement of [
      "$1$2$3$1$2$3",
      "$1<span hidden>$2</span>$3",
      "$1" + heading.replace("2027", "2026") + "$3",
    ]) {
      const body = capture.body.replace(pattern, replacement);
      assert.notEqual(body, capture.body);
      assert.equal(readNovarockEditionProof(input.source, { ...capture, body }), null);
    }
  }
});

test("sealed edition proof binds both official responses and the required discovery receipt", async () => {
  const { recipe } = await replayNovarockMigrationCase(input);
  const { preview, editionProof, ticketReviewTarget } = recipe;
  const captures = responses.map(({ url, body }) => ({
    url,
    body,
    format: "html",
    observedAt: input.observedAt,
  }));
  assert.equal(editionProof.entry.documentSha256, responses[0].expectedSha256);
  assert.equal(editionProof.ticket.documentSha256, responses[1].expectedSha256);
  assert.equal(editionProof.discovery.targetUrl, tickets);
  assert.match(ticketReviewTarget.editionProofSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(proveNovarockCollectedEdition(input.source, preview, captures), editionProof);
  assert.equal(proveNovarockCollectedEdition(input.source, preview, [captures[1]]), null);
  const [entry, ticket] = preview.steps;
  const drift = {
    ...ticket,
    discovery: { ...ticket.discovery, parentDocumentSha256: "0".repeat(64) },
  };
  assert.equal(
    proveNovarockCollectedEdition(input.source, { ...preview, steps: [entry, drift] }, captures),
    null,
  );
  assert.equal(
    proveNovarockCollectedEdition(input.source, preview, [
      { ...captures[0], body: captures[0].body + "\n" },
      captures[1],
    ]),
    null,
  );
});

test("ordinary recipe readers can seal a fixture ticket companion without enabling extended readers", () => {
  const marker = '<span id="fixture-edition">2027</span>';
  const recipe = structuredClone(input.recipe);
  for (const step of recipe.steps) {
    delete step.section;
    step.fields = {};
    step.edition = { kind: "html", selector: "#fixture-edition" };
  }
  recipe.steps[0].fields.lineup = { kind: "html", selector: "#fixture-artist" };
  const { binding, recipe: admitted } = validateRecipeDraft(input.binding, recipe);
  const captures = responses.map(({ url, body }) => ({
    url,
    body: body.replace(
      "</body>",
      marker +
        (url === lineup ? '<span id="fixture-artist">Fixture Artist</span>' : "") +
        "</body>",
    ),
    format: "html",
    observedAt: input.observedAt,
  }));
  assert(captures.every(({ body }) => body.includes(marker)));
  const sealed = prepareRecipeCaptureSet(binding, admitted, captures, input.expiresAt);
  const replay = replaySealedRecipe(
    binding,
    admitted,
    sealed.sha256,
    sealed.manifest,
    captures,
    input.replayAt,
  );
  assert.equal(replay.status, "replayed");
  const { preview } = replay;
  assert.equal(preview.requiredCollectionComplete, true);
  assert.deepEqual(Object.keys(preview.observations), ["lineup"]);
  const observed = observeNovarockCollectedStock(input.source, preview, captures);
  assert.equal(observed.claim.value.stock, "available");
  assert.equal(observed.stock.evidence.documentSha256, sealed.manifest.documents[1].sha256);
  const [entry, ticket] = preview.steps;
  for (const step of [
    { ...ticket, required: false },
    { ...ticket, discovery: undefined },
    { ...ticket, discovery: { ...ticket.discovery, parentDocumentSha256: "0".repeat(64) } },
  ]) {
    assert.equal(
      observeNovarockCollectedStock(input.source, { ...preview, steps: [entry, step] }, captures),
      null,
    );
  }
  assert.equal(observeNovarockCollectedStock(input.source, preview, [captures[0]]), null);
});

test("a required ticket HTTP failure survives sealing and suppresses legacy extraction", async () => {
  const failed = { ...responses[1], status: 503, body: "", expectedSha256: sha256Text("") };
  const result = await replayNovarockMigrationCase({ ...input, responses: [responses[0], failed] });
  assert.deepEqual(result.legacy, {
    requests: [lineup, tickets],
    status: 503,
    extraction: null,
    decision: null,
  });
  assert.deepEqual(result.recipe.requests, [lineup, tickets]);
  assert.equal(result.recipe.preview.requiredCollectionComplete, false);
  assert.deepEqual(result.recipe.acquisitionFailures, [
    { stepId: "tickets", reason: "http", status: 503 },
  ]);
  assert.equal(result.recipe.manifest.documents.length, 1);
  assert.equal(result.recipe.review.requiredCollectionComplete, false);
  assert.equal(result.recipe.stock, null);
  assert.deepEqual(result.recipe.ticketReview.supported, []);
  assert.equal(result.ticketComparison.outcome, "matchingHttpFailure");
  assert.equal(result.ticketComparison.recipeChanges, null);
});

test("missing link to the companion is a mismatch, not an HTTP failure", async () => {
  const body = responses[0].body.replace('id="menu-item-841"', 'id="menu-item-drifted"');
  const changed = { ...responses[0], body, expectedSha256: sha256Text(body) };
  const result = await replayNovarockMigrationCase({
    ...input,
    responses: [changed, responses[1]],
  });
  assert.deepEqual(result.legacy.requests, [lineup, tickets]);
  assert.deepEqual(result.recipe.requests, [lineup]);
  assert.equal(result.recipe.preview.steps[1].reason, "linkEvidence");
  assert.equal(result.recipe.acquisitionFailures, undefined);
  assert.equal(result.recipe.stock, null);
  assert.equal(result.ticketComparison.outcome, "collectionIncomplete");
});

test("missing, substituted or optional ticket inputs cannot enter the required-pair comparison", async () => {
  await assert.rejects(
    replayNovarockMigrationCase({ ...input, responses: responses.slice(0, 1) }),
    /one retained response/,
  );
  const tampered = { ...responses[1], body: responses[1].body + "\n" };
  await assert.rejects(
    replayNovarockMigrationCase({ ...input, responses: [responses[0], tampered] }),
    /unpinned/,
  );
  const optional = structuredClone(input);
  optional.recipe.steps[1].required = false;
  await assert.rejects(replayNovarockMigrationCase(optional), /must require/);
  assert.throws(
    () =>
      replaySingleDocumentMigrationCase({
        ...input,
        sourceId: "source",
        editionId: "edition",
      }),
    /requires both lineup and ticket documents/,
  );
});

test("only one visible, exact ordinary-pass heading may establish the ticket edition", async () => {
  for (const body of [
    responses[1].body.replace(/(>\s*)Festivalpass 2027(\s*<\/h3>)/, "$1Festivalpass 2026$2"),
    responses[1].body.replace(/(>\s*)VIP Festivalpässe 2027(\s*<\/h3>)/, "$1Festivalpass 2026$2"),
    responses[1].body.replace(
      /(<h3 class="ticketCard__title[^"]*")(?=>\s*Festivalpass 2027)/,
      "$1 hidden",
    ),
  ]) {
    assert.notEqual(body, responses[1].body);
    const ticket = { ...responses[1], body, expectedSha256: sha256Text(body) };
    const result = await replayNovarockMigrationCase({
      ...input,
      responses: [responses[0], ticket],
    });
    assert.equal(result.recipe.preview.steps[1].reason, "editionEvidence");
    assert.deepEqual(result.recipe.ticketReview.batch.observations, []);
    assert.equal(result.recipe.preview.requiredCollectionComplete, false);
  }
});

test("long scoped child chains do not widen ordinary recipe readers", async () => {
  const ordinary = structuredClone(input);
  delete ordinary.recipe.steps[0].edition.yearAffixes;
  await assert.rejects(
    replayNovarockMigrationCase(ordinary),
    /Long child chains require scoped offline/,
  );
});

function changeOrdinaryOffer(doc, change) {
  return doc.replace(
    /<li class="ticketCard__offer is:available">\s*<h4[^>]*>\s*Festivalpass\s*<\/h4>[\s\S]*?<\/li>/,
    change,
  );
}

test("ordinary-pass sold-out notice proposes a change; an already sold-out baseline is a no-op", async () => {
  const modified = mutateDocument(1, (doc) =>
    changeOrdinaryOffer(doc, (offer) =>
      offer
        .replace("is:available", "is:sold_out")
        .replace(
          /<a\b[^>]*>[\s\S]*?<\/a>/,
          '<span class="ticketCard__offerInfoNotice">Sold Out!</span>',
        ),
    ),
  );
  for (const ticketStatus of ["available", "sold_out"]) {
    const result = await replayNovarockMigrationCase({
      ...input,
      baseline: { ...input.baseline, ticketStatus, ticketsUrl: tickets },
      responses: modified,
    });
    assert.equal(result.recipe.stock.status, "sold_out");
    assert.equal(result.recipe.ticketReview.supported[0][0].value.stock, "soldOut");
    assert.equal(result.ticketComparison.outcome, "matchingStockDecision");
    assert.equal(
      result.ticketComparison.recipeChanges.length,
      ticketStatus === "available" ? 1 : 0,
    );
  }
});

const unprovenCases = [
  [
    "a different product tier",
    "offer",
    (offer) => offer.replace(/(>\s*)Festivalpass(\s*<\/h4>)/, "$1VIP Festivalpass$2"),
  ],
  [
    "a purchase link for the wrong edition",
    "stock",
    (offer) => offer.replace("nova-rock-2027-", "nova-rock-2026-"),
  ],
  ["duplicate ordinary offers", "offer", (offer) => offer + offer],
  ["the purchase link alone", "stock", (offer) => offer.replace(" is:available", "")],
  [
    "contradictory status classes",
    "conflict",
    (offer) => offer.replace("is:available", "is:available is:sold_out"),
  ],
  ["hidden stock evidence", "visibility", (offer) => offer.replace("<strong>", "<strong hidden>")],
];
for (const [label, reason, change] of unprovenCases) {
  test(`an ordinary-pass heading does not make ${label} stock evidence`, async () => {
    const result = await replayNovarockMigrationCase({
      ...input,
      baseline: { ...input.baseline, ticketStatus: "sold_out", ticketsUrl: tickets },
      responses: mutateDocument(1, (doc) => changeOrdinaryOffer(doc, change)),
    });
    assert.equal(result.recipe.preview.requiredCollectionComplete, true);
    assert.equal(result.recipe.stock.status, "unproven");
    assert.equal(result.recipe.stock.reason, reason);
    assert.deepEqual(result.recipe.ticketReview.supported, []);
    assert.deepEqual(result.ticketComparison.recipeChanges, []);
    assert.equal(result.ticketComparison.outcome, "bothUnproven");
  });
}

test("the comparison exposes a legacy availability decision from a hidden offer ancestor", async () => {
  const result = await replayNovarockMigrationCase({
    ...input,
    responses: mutateDocument(1, (doc) =>
      doc.replace('<ul class="ticketCard__offers">', '<ul class="ticketCard__offers" hidden>'),
    ),
  });
  assert.equal(result.recipe.stock.reason, "visibility");
  assert.equal(result.ticketComparison.legacyStock, "available");
  assert.equal(result.ticketComparison.outcome, "different");
  assert.deepEqual(result.ticketComparison.recipeChanges, []);
});

test("contradictory card billing is not inferred from position or the recipe's unranked result", async () => {
  const result = await replayNovarockMigrationCase({
    ...input,
    responses: mutateDocument(0, (doc) =>
      doc.replace(
        "artistCollection__artist--headliner",
        "artistCollection__artist--headliner artistCollection__artist--support",
      ),
    ),
  });
  assert.ok(result.recipe.preview.observations.lineup);
  assert.equal(result.billingComparison.recipe, null);
});

test("protected planner and legacy both add one support act and preserve the independent roster", async () => {
  const changed = await replayNovarockMigrationCase(decisionFixture());
  const unchanged = await replayNovarockMigrationCase(decisionFixture({ added: true }));
  assert.equal(changed.billingComparison.outcome, "matchingObservedBilling");
  assert.equal(changed.billingComparison.lineupPlan.status, "additions");
  assert.deepEqual(changed.billingComparison.lineupPlan.additions, ["test-4"]);
  assert.equal(changed.billingComparison.matchingLineupAdditions, true);
  assert.deepEqual(
    changed.billingComparison.legacyLineupChanges.map(({ kind, after }) => [kind, after]),
    [["artist_added", "Evanescence"]],
  );
  assert.equal(unchanged.billingComparison.lineupPlan.status, "noChanges");
  assert.deepEqual(unchanged.billingComparison.legacyLineupChanges, []);
  assert.equal(unchanged.billingComparison.matchingLineupAdditions, true);
  assert.notEqual(changed.baselineDigest, unchanged.baselineDigest);
  assert.equal(unchanged.migrationStatus, "blocked");
});

test("protected support-only planning cannot reinterpret headliner evidence", async () => {
  for (const [options, reason] of [
    [{ conflict: true }, "reviewedBillingConflict"],
    [{ missingHeadliner: true }, "headlinerPublicationUnsupported"],
  ]) {
    const { billingComparison } = await replayNovarockMigrationCase(decisionFixture(options));
    assert.deepEqual(billingComparison.lineupPlan, { status: "blocked", reason });
    assert.equal(billingComparison.matchingLineupAdditions, null);
  }
});

test("the complete frozen index and required ticket capture fence the lineup plan", async () => {
  const fixture = decisionFixture();
  const cases = [
    [{ artists: frozenArtists.filter(({ id }) => id !== "test-4") }, "globalIdentityUnproven"],
    [
      {
        artists: [
          ...frozenArtists,
          { id: "another-fixture-owner", name: "Evanescence", aliases: [] },
        ],
      },
      "globalIdentityUnproven",
    ],
    [
      { responses: [fixture.responses[0], { ...responses[1], status: 503 }] },
      "requiredBillingEvidenceMissing",
    ],
  ];
  for (const [changes, reason] of cases) {
    const result = await replayNovarockMigrationCase({ ...fixture, ...changes });
    assert.deepEqual(result.billingComparison.lineupPlan, { status: "blocked", reason });
    assert.equal(result.billingComparison.matchingLineupAdditions, null);
  }
});

test("the separate offline ticket intent matches only the exact sealed candidate and baseline", async () => {
  const { recipe } = await replayNovarockMigrationCase(input);
  const target = recipe.ticketReviewTarget;
  assert.equal(recipe.ticketIntentMatch, "notSubmitted");
  assert.equal(target.editionYear, input.baseline.editionYear);
  const replay = (ticketReviewIntent, overrides = {}) =>
    replayNovarockMigrationCase({ ...input, ...overrides, ticketReviewIntent });
  const matching = await replay(structuredClone(target));
  assert.equal(matching.recipe.ticketIntentMatch, "exactFixtureMatch");
  assert.equal(matching.migrationStatus, "blocked");

  for (const intent of [
    { ...target, editionYear: 2026 },
    { ...target, action: "offline.recipe.review-ticket-stock.v1" },
    { ...target, editionProofSha256: "f".repeat(64) },
    { ...target, candidateSha256: "f".repeat(64) },
    { ...target, captureId: "f".repeat(64) },
    { manifestSha256: target.manifestSha256, captureId: target.captureId, artists: [] },
  ]) {
    assert.equal((await replay(intent)).recipe.ticketIntentMatch, "intentMismatch");
  }

  const evidenceDrift = await replay(target, {
    responses: mutateDocument(1, (doc) => doc + "\n"),
  });
  assert.equal(evidenceDrift.ticketComparison.outcome, "matchingStockDecision");
  assert.equal(evidenceDrift.recipe.ticketIntentMatch, "intentMismatch");

  const noOp = await replay(target, {
    baseline: { ...input.baseline, ticketStatus: "available", ticketsUrl: tickets },
  });
  assert.equal(noOp.recipe.ticketIntentMatch, "intentMismatch");
  assert.deepEqual(noOp.ticketComparison.recipeChanges, []);
  const exactNoOp = await replay(noOp.recipe.ticketReviewTarget, {
    baseline: { ...input.baseline, ticketStatus: "available", ticketsUrl: tickets },
  });
  assert.equal(exactNoOp.recipe.ticketIntentMatch, "exactFixtureMatch");
  assert.deepEqual(exactNoOp.ticketComparison.recipeChanges, []);

  const wrongEdition = await replay(target, {
    responses: mutateDocument(1, (doc) =>
      doc.replace(/(>\s*)Festivalpass 2027(\s*<\/h3>)/, "$1Festivalpass 2026$2"),
    ),
  });
  assert.equal(wrongEdition.recipe.ticketIntentMatch, "stockUnproven");
  assert.equal(wrongEdition.recipe.ticketReviewTarget, null);
});
