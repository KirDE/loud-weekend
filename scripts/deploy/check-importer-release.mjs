import assert from "node:assert/strict";
import { load } from "cheerio";
import { verifyProgramCandidateEvidence } from "../../lib/ingestion/recipe-program/candidate-evidence.ts";
import { hasStableStockStyleContext } from "../../lib/ingestion/recipe-program/stock-statement-css.ts";

// Run inside the extracted or containerized release after its production-only install.
assert.equal(typeof verifyProgramCandidateEvidence, "function");
const html = load(
  "<style>main:nth-child(2) {display:none}</style><main><article>Notice</article></main>",
);
assert.equal(hasStableStockStyleContext(html, html("article")), true);
html("main").before("<aside>Unrelated</aside>");
assert.equal(hasStableStockStyleContext(html, html("article")), false);

const [service] = process.argv.slice(2);
if (service) {
  const local = new URL(service);
  assert.equal(local.protocol, "http:");
  assert.equal(local.hostname, "127.0.0.1");
  assert.equal(service, local.origin);
  const response = await fetch(new URL("/api/admin/importer-recipes/", local), {
    method: "POST",
    headers: { "content-type": "application/json", origin: local.origin },
    body: JSON.stringify({ operation: "validate", binding: null, recipe: null }),
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(
    response.status,
    401,
    "the packaged importer must reach its administrator session check",
  );
  assert.deepEqual(await response.json(), { error: "Administrator session required." });
}
console.log("IMPORTER_RELEASE_ACCEPTANCE: packaged importer loads and checks stock evidence");
