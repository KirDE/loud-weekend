// test-suite: sources
import assert from "node:assert/strict";
import test from "node:test";
import type { FestivalSource } from "../lib/ingestion/types.ts";
import { validateSource } from "../lib/sources/repository.ts";

const source: FestivalSource = {
  festivalSlug: "synthetic-festival",
  url: "https://source.example.test/",
  editionYear: 2027,
  strategies: ["official_markup"],
  refreshPolicy: "daily",
  enabled: true,
};
test("the stored parser key repeats the stored strategies", () => {
  assert.equal(validateSource(source), "official_markup:synthetic-festival");
  assert.equal(
    validateSource({
      ...source,
      strategies: ["json_ld_event", "html_fallback"],
      fetchUrl: "https://feed.example.test/",
      headers: { "x-test": "fixture" },
      followLinkPattern: "^/news/[a-z]+/$",
    }),
    "json_ld_event+html_fallback",
  );
});
test("configuration rejects a wrong parser key, invalid URL, regex and edition", () => {
  assert.throws(() => validateSource({ ...source, parserKey: "unknown" }), /parser key/);
  assert.throws(() => validateSource({ ...source, festivalSlug: "Not A Slug" }), /festival slug/);
  assert.throws(() => validateSource({ ...source, url: "file:///tmp/test" }), /URL/);
  assert.throws(
    () => validateSource({ ...source, fetchUrl: "https://user:pass@example.test/" }),
    /URL/,
  );
  assert.throws(() => validateSource({ ...source, followLinkPattern: "(" }), /regex/);
  assert.throws(() => validateSource({ ...source, followLinkPattern: "^(a+)+$" }), /regex/);
  assert.throws(() => validateSource({ ...source, editionYear: 0 }), /edition/);
});
