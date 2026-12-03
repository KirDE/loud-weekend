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
  artists: [],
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

test("real pages replay through both paths with edition proof but without recipe stock proof", async () => {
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
  assert.ok(result.evidenceGaps.includes("recipeTicketOfferNotEvaluated"));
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
