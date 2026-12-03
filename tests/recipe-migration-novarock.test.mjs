import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { replaySingleDocumentMigrationCase } from "../lib/ingestion/recipe-migration-case.ts";
import { replayNovarockMigrationCase } from "../lib/ingestion/recipe-migration-novarock.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

const origin = "https://www.novarock.at";
const lineup = origin + "/lineup/";
const tickets = origin + "/tickets/";
const read = (suffix) =>
  readFile(
    new URL(`./fixtures/official-markup/novarock-feedback-${suffix}.html`, import.meta.url),
    "utf8",
  );
const responses = [
  {
    url: lineup,
    status: 200,
    contentType: "text/html",
    body: await read("lineup"),
    expectedSha256: "bc00681acd4b8251fa1f35fd4613209ccc9481c48fef207d1484c32804fc4853",
  },
  {
    url: tickets,
    status: 200,
    contentType: "text/html",
    body: await read("tickets"),
    expectedSha256: "e758c7f114430de68de52d39a5106fedc95d5a182682c1f2bb7bb8ccb32107b4",
  },
];
const input = {
  sourceId: "nova-source-fixture",
  editionId: "nova-edition-fixture",
  source: {
    url: lineup,
    enabled: true,
    strategies: ["official_markup"],
    refreshPolicy: "daily",
    editionYear: 2027,
    festivalSlug: "nova-rock",
  },
  baseline: {
    slug: "nova-rock",
    editionYear: 2027,
    headliners: [],
    lineup: [],
    status: "confirmed",
  },
  // Synthetic immutable IDs for comparison only; there are no production aliases here.
  artists: [
    { id: "fixture-headliner", name: "Die Toten Hosen", aliases: [] },
    { id: "fixture-support", name: "Static-X", aliases: [] },
  ],
  binding: {
    version: 1,
    revision: 1,
    bindingId: "nova-fixture",
    editionYear: 2027,
    origin,
    entryPath: "/lineup/",
    documentPaths: ["/lineup/", "/tickets/"],
  },
  recipe: {
    version: 1,
    revision: 1,
    recipeId: "nova-fixture",
    steps: [
      {
        id: "lineup",
        access: { kind: "entry" },
        format: "html",
        section: ".lineupArchive",
        edition: {
          kind: "html",
          selector: ".lineupArchive__header > .layoutBlock__content > .lineup__headerContent > h1",
          yearAffixes: { before: "Line-Up ", after: "" },
        },
        fields: {
          lineup: {
            kind: "html",
            selector: ".lineupArchive__content > div > ul > li > a > div > h2",
          },
        },
      },
      {
        id: "tickets",
        access: {
          kind: "link",
          from: "lineup",
          selector: "#menu-item-841 > a",
          targetPath: "/tickets/",
        },
        format: "html",
        section: "main",
        edition: {
          kind: "html",
          selector:
            "div > .wp-block-column > .ticketOffersBlock > ul > .ticketCard > .ticketCard__content > h3",
          yearAffixes: { before: "Festivalpass ", after: "", selectUniqueMatch: true },
        },
        fields: {},
      },
    ],
  },
  observedAt: "2026-10-10T13:59:00.000Z",
  replayAt: "2026-10-10T14:00:00.000Z",
  expiresAt: "2026-10-10T15:00:00.000Z",
  responses,
};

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

function mutateDocument(index, change) {
  const response = responses[index];
  const body = change(response.body);
  assert.notEqual(body, response.body);
  return responses.map((item, i) =>
    i === index ? { ...response, body, expectedSha256: sha256Text(body) } : item,
  );
}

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

// A reduced offline decision fixture, not a reconstruction of any historic catalogue.
// IDs and receipt hashes are test-only, with no aliases or inferred identity links.
const frozenNames = [
  "Die Toten Hosen",
  "The Smashing Pumpkins",
  "Faith No More",
  "Die Ärzte",
  "Evanescence",
  "Independent Fixture Act",
];
const frozenArtists = frozenNames.map((name, i) => ({
  name,
  id: `test-${i}`,
  slug: `test-${i}`,
  aliases: [],
}));
const decisionResponses = mutateDocument(0, (doc) => {
  let index = 0;
  return doc.replace(/<li class="artistCard[^"]*"[^>]*>[\s\S]*?<\/li>/g, (card) =>
    index++ < 5 ? card : "",
  );
});

function decisionFixture({ added = false, missingHeadliner = false, conflict = false } = {}) {
  const identities = frozenArtists.map((artist) => ({
    ...artist,
    identitySha256: sha256Text(JSON.stringify(artist)),
  }));
  const lineup = identities.flatMap(({ id, name, aliases }, position) =>
    (position === 4 && !added) || (position === 0 && missingHeadliner)
      ? []
      : [
          {
            artistId: id,
            position,
            billing: position < 4 && !(position === 0 && conflict) ? "HEADLINER" : "LINEUP",
            status: "ANNOUNCED",
            artist: { name, aliases },
          },
        ],
  );
  return {
    ...input,
    responses: decisionResponses,
    artists: frozenArtists,
    baseline: {
      ...input.baseline,
      completeness: "partial",
      headliners: lineup.filter((row) => row.billing === "HEADLINER").map((row) => row.artist.name),
      lineup: lineup.filter((row) => row.billing === "LINEUP").map((row) => row.artist.name),
    },
    reviewedLineup: {
      lineup,
      completeness: "PARTIAL",
      finalLineupFingerprint: null,
      identities,
      selection: identities.slice(0, 5).map(({ name, id, identitySha256 }) => ({
        billingText: name,
        artistId: id,
        identitySha256,
      })),
    },
  };
}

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
