import assert from "node:assert/strict";
import test from "node:test";
import { verifyProgramCardLineupEvidence } from "../lib/ingestion/recipe-program/card-lineup-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { programReviewPreview } from "../lib/ingestion/recipes/program-review-preview.ts";
import { replayRecipe } from "../lib/ingestion/recipes/replay.ts";
import {
  prepareRecipeCaptureSet,
  readSealedRecipePair,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import {
  datedLineupFixtureBinding as binding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl as sourceUrl,
} from "./support/recipe-lineup-cards.ts";

const [step] = datedLineupFixtureRecipe.steps;
const recipe = {
  ...datedLineupFixtureRecipe,
  steps: [
    { ...step, lineupCardInterval: { ...step.lineupCardInterval, reviewPolicy: "additive" } },
  ],
};
const observedAt = "2026-12-09T15:00:00.000Z";
const html = datedLineupFixtureHtml();
const capture = { body: html, url: sourceUrl, format: "html", observedAt };
const expiresAt = "2026-12-10T15:00:00.000Z";
const sealed = prepareRecipeCaptureSet(binding, recipe, [capture], expiresAt);
const { pairSha256 } = sealed.manifest;
const festivalSlug = "fixture";
const authority = {
  festivalSlug,
  sourceUrl,
  editionYear: 2027,
  allowedFields: ["lineup"],
  cardWitness: { revision: 1, pairSha256 },
  cardPair: readSealedRecipePair(binding, recipe, pairSha256),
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

test("an additive card witness reads the full program entry while declarative replay stays bounded", () => {
  const prior = replayRecipe(binding, recipe, [capture]).observations.lineup;
  for (const bytes of [524288, 524289, 1048576, 1048577, 10_485_760]) {
    const body = padded(bytes);
    const result = verify(body);
    assert.equal(result.status, "verified", String(bytes));
    assert.deepEqual(result.observation, {
      ...prior,
      evidence: { ...prior.evidence, documentSha256: sha256Text(body) },
    });
    if (bytes > 524288) {
      const captures = [{ ...capture, body }];
      assert.throws(() => replayRecipe(binding, recipe, captures), /Invalid captured document/);
      assert.throws(
        () => prepareRecipeCaptureSet(binding, recipe, captures, expiresAt),
        /Invalid captured/,
      );
    }
  }
  assert.deepEqual(verify(padded(10_485_761)), {
    status: "blocked",
    reason: "programCaptureMismatch",
  });
  assert.deepEqual(prepareRecipeCaptureSet(binding, recipe, [capture], expiresAt), sealed);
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
});

test("larger cards still require the exact role, URL, time, order, interval and surviving locators", () => {
  const body = padded(524289);
  for (const changes of [
    { stepId: "child" },
    { url: sourceUrl + "other" },
    { observedAt: expiresAt },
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
