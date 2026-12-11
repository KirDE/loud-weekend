import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { archiveFixtureBodies } from "./support/recipe-archive-watch.ts";

const source = {
  festivalSlug: "full-force",
  url: "https://full-force.de/",
  editionYear: 2027,
  strategies: ["manual_review"],
  enabled: true,
  refreshPolicy: "daily",
};
const current = {
  slug: source.festivalSlug,
  editionYear: source.editionYear,
  lineup: ["Verified support"],
  headliners: ["Verified headline"],
  status: "partial",
  ticketStatus: "unknown",
  city: "Ferropolis",
};

for (const locale of ["home", "english"])
  test(`retired archive extractor is unavailable for ${locale} through legacy dispatch`, async () => {
    const html = await readFile(archiveFixtureBodies(locale), "utf8");
    const candidate = extractFestivalCandidate(html, source, "2026-10-10T13:00:00.000Z");
    assert.deepEqual(candidate.evidence, []);
    assert.deepEqual(candidate.observedEditionYears, []);
    assert.deepEqual(candidate.warnings, [
      "Manual review only: no trustworthy automated extraction path",
    ]);
    const result = evaluateCandidate(current, candidate);
    assert.deepEqual(result.changes, []);
    assert.equal(result.publishable, false);
  });
