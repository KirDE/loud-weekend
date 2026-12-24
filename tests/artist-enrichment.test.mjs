// test-suite: artist-enrichment
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

const moduleUrl = new URL("../scripts/enrich-artists.mjs", import.meta.url);

test("artist enrichment script exposes operational safety controls", async () => {
  const source = await readFile(moduleUrl, "utf8");
  assert.match(source, /1100/);
  assert.match(source, /multiple_exact_matches/);
  assert.match(source, /manualReview/);
  assert.match(source, /claimOperationalState/);
  assert.match(source, /store.save/);
  assert.doesNotMatch(source, /data\/|writeFile|rename/);
  assert.doesNotMatch(source, /client.secret|api.key/i);
});
