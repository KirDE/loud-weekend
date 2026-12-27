import assert from "node:assert/strict";
import test from "node:test";
import { verifyProgramCardLineupEvidence } from "../lib/ingestion/recipe-program/card-lineup-evidence.ts";
import {
  readProgramCardLineup,
  readProgramCardPair,
} from "../lib/ingestion/recipe-program/card-witness.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { programReviewPreview } from "../lib/ingestion/recipes/program-review-preview.ts";
import { RecipeReplayError } from "../lib/ingestion/recipes/replay.ts";
import { reconcileSealedRecipeReview } from "../lib/ingestion/recipes/review-observations.ts";
import {
  datedLineupFixtureBinding as binding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe as recipe,
  datedLineupFixtureUrl as sourceUrl,
} from "./support/recipe-lineup-cards.ts";

const [step] = recipe.steps;
const observedAt = "2026-12-09T15:00:00.000Z";
const html = datedLineupFixtureHtml();
const capture = { body: html, url: sourceUrl, format: "html", observedAt };
// Selections in the database name their card draft by this digest, so it must never change.
const pairSha256 = "aaa08a0e01946eadcdb274fc14ad68c39e9ccb3f8e129ca74bc5447af439c361";
const cardPair = readProgramCardPair(binding, recipe, pairSha256);
const festivalSlug = "fixture";
const authority = {
  festivalSlug,
  sourceUrl,
  editionYear: 2027,
  allowedFields: ["lineup"],
  cardWitness: { revision: 1, pairSha256 },
  cardPair,
};
const interval = { startDate: "2027-08-20", endDate: "2027-08-22" };
const candidate = {
  schemaVersion: 1,
  festivalSlug,
  sourceUrl,
  fetchedAt: observedAt,
  warnings: [],
  observedEditionYears: [2027],
  evidence: ["startDate", "endDate", "lineup", "status"].map((field) => ({
    field,
    sourceUrl,
    observedAt,
  })),
  ...interval,
  lineup: ["Zebra", "Antelope"],
  status: "partial",
  artistListMode: "additive",
  lineupScope: "announcement",
};
const sourceProof = { document: "entry", interval };
const verify = (body, proposal = { candidate, sourceProof }, changes = {}) =>
  verifyProgramCardLineupEvidence(
    proposal,
    { ...capture, stepId: "entry", body, ...changes },
    authority,
  );
const padded = (bytes) => html + " ".repeat(bytes - Buffer.byteLength(html));

test("a card witness reads only the exact retired draft that its digest names", () => {
  assert.deepEqual(cardPair, { binding, recipe });
  assert.equal(readProgramCardPair(binding, recipe, "b".repeat(64)), null);
  assert.equal(readProgramCardPair({ ...binding, revision: 2 }, recipe, pairSha256), null);
  const bill = { ...step, lineupCardInterval: { ...step.lineupCardInterval, reviewPolicy: "all" } };
  assert.equal(readProgramCardPair(binding, { ...recipe, steps: [bill] }, pairSha256), null);
});

test("a card witness reads the full program entry", () => {
  const prior = readProgramCardLineup(cardPair, capture);
  assert.deepEqual(prior.value, candidate.lineup);
  assert.deepEqual(prior.interval, {
    ...interval,
    cardCount: 2,
    selector: step.lineupCardInterval.dateSelector,
  });
  for (const bytes of [524288, 1048577, 10_485_760]) {
    const body = padded(bytes);
    const result = verify(body);
    assert.equal(result.status, "verified", String(bytes));
    assert.deepEqual(result.observation, {
      ...prior,
      evidence: { ...prior.evidence, documentSha256: sha256Text(body) },
    });
  }
  assert.deepEqual(verify(padded(10_485_761)), {
    status: "blocked",
    reason: "programCaptureMismatch",
  });
});

test("review projects the predecessor step and digest of the complete stored program entry", () => {
  const body = padded(1048576);
  const review = programReviewPreview(
    { binding, recipe: { recipeId: "dated-card-program", revision: 2 } },
    [{ ...capture, body }],
    { status: "parsed", value: { candidate, sourceProof } },
    authority,
  );
  assert.equal(review.status, "projected");
  assert.deepEqual(review.preview.documents, [
    { url: sourceUrl, observedAt, documentSha256: sha256Text(body), stepId: step.id },
  ]);
  assert.deepEqual(review.preview.observations.lineup.value, candidate.lineup);
  const { batch } = reconcileSealedRecipeReview({
    captureId: "run",
    attempt: { sourceId: "source", editionId: "edition" },
    preview: review.preview,
  });
  assert.equal(batch.steps[0].capture.documentSha256, sha256Text(body));
  assert.deepEqual(
    batch.observations,
    candidate.lineup.map((billingText, index) => ({
      kind: "artist",
      assertion: "announced",
      value: { billingText, identity: { status: "unresolved" }, billingClaim: "unspecified" },
      evidence: {
        stepId: step.id,
        section: step.section,
        valueLocation: `html:${step.fields.lineup.selector}[${index}]`,
        editionLocation: `html:${step.edition.selector}`,
        observedYears: [2027],
      },
    })),
  );
});

test("larger cards still require the exact role, URL, time, order, interval and surviving locators", () => {
  const body = padded(524289);
  for (const changes of [
    { stepId: "child" },
    { url: sourceUrl + "other" },
    { observedAt: "2026-12-10T15:00:00.000Z" },
  ])
    assert.equal(verify(body, undefined, changes).reason, "programCaptureMismatch");
  for (const changes of [{ lineup: [...candidate.lineup].reverse() }, { startDate: "2027-08-21" }])
    assert.equal(
      verify(body, { candidate: { ...candidate, ...changes }, sourceProof }).reason,
      "programLineupUnproven",
    );
  const dateSelector = ".uk-padding-small > .el-content > h6";
  const repaired = { candidate, sourceProof: { ...sourceProof, locators: { dateSelector } } };
  const moved = body.replaceAll("<h5>", "<h6>").replaceAll("</h5>", "</h6>");
  assert.equal(verify(moved, repaired).locatorOverride, dateSelector);
  const competing = moved.replace("<h6>", "<h5>21 ● 22 ● 23 August</h5><h6>");
  assert.equal(verify(competing, repaired).reason, "programLineupUnproven");
});

test("dated cards keep their order, their interval and an act with a year as its name", () => {
  const body = datedLineupFixtureHtml(
    ["Zebra", "1914", "Antelope"].map((name) => ({ name, date: "13 ● 14 ● 15 August" })),
  );
  const { value, items, interval } = readProgramCardLineup(cardPair, { ...capture, body });
  assert.deepEqual(value, ["Zebra", "1914", "Antelope"]);
  assert.deepEqual(
    items,
    value.map((value, matchIndex) => ({ value, matchIndex })),
  );
  assert.deepEqual(interval, {
    startDate: "2027-08-13",
    endDate: "2027-08-15",
    cardCount: 3,
    selector: step.lineupCardInterval.dateSelector,
  });
});

test("dated cards reject ambiguous page identity, partial bills and inconsistent dates", () => {
  const body = html;
  const editionCases = [
    body.replace("Lineup 2027", "Program"),
    body.replace("Lineup 2027", "Lineup 2026"),
    body.replace("Artistes 2027", "Artistes 2026"),
    body.replace("<h1>Promotion</h1>", "<h1>lineup 2026</h1>"),
    body.replace("</title>", "</title><title>Artistes 2027 | Rock The Lakes</title>"),
    body.replace("<h1>Lineup 2027", '<h1 style="opacity: 0%">Lineup 2027'),
    body.replace(/<link rel="canonical"[^>]+>/, ""),
    body.replace(sourceUrl, "https://different.example/artistes-2027/"),
    body.replace(sourceUrl, sourceUrl.slice(0, -1)),
    body.replace("</body>", '<link rel="canonical" href="https://different.example/"></body>'),
    body.replace("</head>", '<base href="https://different.example/"></head>'),
  ];
  const fieldCases = [
    body.replace("20 ● 21 ● 22 August", "13 ● 14 ● 15 August"),
    body.replace("20 ● 21 ● 22 August", "20 ● 22 ● 23 August"),
    body.replace("20 ● 21 ● 22 August", "20 ● 21 ● 22 August 2026"),
    body.replaceAll("20 ● 21 ● 22 August", "28 ● 29 ● 30 February"),
    body.replaceAll("20 ● 21 ● 22 August", "20-21-22 August"),
    body.replace(/<h5>[^<]*<span>[^<]*<\/span><\/h5>/, ""),
    body.replace("</h5>", "</h5><h5>20 ● 21 ● 22 August</h5>"),
    body.replace("<h5>", '<h5 style="opacity: 0%">'),
    body.replace("<h5>", "<div><h5>").replace("</h5>", "</h5></div>"),
    body.replace(
      'class="el-item"><a href="https://artist.example/"',
      'class="off-path"><a href="https://artist.example/"',
    ),
    body.replace("</main>", '<div class="el-item"><h3>Other Act</h3></div></main>'),
    body.replace("Antelope", "zebra"),
    body.replace("Zebra", " "),
    datedLineupFixtureHtml([]),
    datedLineupFixtureHtml(Array.from({ length: 151 }, (_, index) => ({ name: `Act ${index}` }))),
  ];
  for (const invalid of [...editionCases, ...fieldCases]) {
    assert.notEqual(invalid, body);
    assert.throws(
      () => readProgramCardLineup(cardPair, { ...capture, body: invalid }),
      RecipeReplayError,
    );
    assert.equal(verify(invalid).reason, "programLineupUnproven");
  }
  assert.throws(
    () => readProgramCardLineup(cardPair, { ...capture, url: sourceUrl + "2026/" }),
    /Invalid captured document/,
  );
});

test("the locators of a card draft stay bounded", () => {
  for (const change of [
    { cardSelector: ".slot > .card" },
    { groupSelector: "div .bill" },
    { groupSelector: "a > b > c > d > e" },
    { dayCount: 8 },
  ]) {
    const steps = [{ ...step, lineupCardInterval: { ...step.lineupCardInterval, ...change } }];
    const draft = { binding, recipe: { ...recipe, steps } };
    const digest = sha256Text(JSON.stringify(draft));
    assert.equal(readProgramCardPair(binding, draft.recipe, digest), null);
  }
});
