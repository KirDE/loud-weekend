import assert from "node:assert/strict";
import { test } from "node:test";
import { replaySingleDocumentMigrationCase } from "../lib/ingestion/recipe-migration-case.ts";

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

function run(year, names) {
  const html =
    `<h1 id="year">${year}</h1><time class="festival-start" datetime="${year}-06-01"></time>` +
    names.map((name) => `<p class="artist" data-artist="${name}">${name}</p>`).join("");
  return replaySingleDocumentMigrationCase({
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
  });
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
