import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import {
  hasLegacySourceParser,
  sourceParserKey,
  validateSource,
} from "../lib/sources/repository.ts";
import { parserSource } from "./support/parser-source.ts";

const source = parserSource("mera-luna", { url: "https://meraluna.de/" });
const parserKey = "official_markup:mera-luna";

test("the retired M’era Luna key is still metadata for a selected recipe", () => {
  assert.equal(sourceParserKey(source, "recipe"), parserKey);
  assert.equal(hasLegacySourceParser({ ...source, parserKey }), false);
  assert.throws(() => validateSource({ ...source, parserKey }), /Unknown official parser/);
});

test("retained M’era Luna markup cannot invoke the retired legacy implementation", () => {
  const body = readFileSync(
    new URL("./fixtures/mera-luna-2027-partial.html", import.meta.url),
    "utf8",
  );
  const fetchedAt = "2026-10-22T09:11:12Z";
  assert.deepEqual(extractFestivalCandidate(body, source, fetchedAt), {
    schemaVersion: 1,
    festivalSlug: source.festivalSlug,
    sourceUrl: source.url,
    fetchedAt,
    evidence: [],
    warnings: ["Official markup adapter is unavailable for mera-luna"],
    observedEditionYears: [],
  });
});
