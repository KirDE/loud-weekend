// Offline only. Use a dedicated Linux cgroup to measure overall peak memory, including short-lived children.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  PROGRAM_PAGE_BYTES,
  PROGRAM_INPUT_BYTES,
  REPAIR_RESPONSE_BYTES,
} from "../lib/ingestion/program-budgets.ts";
import { repairResponseJson } from "../lib/ingestion/program-repair-wire.ts";
import { RECIPE_PROGRAM_ENGINE, runnerForBinding } from "../lib/ingestion/recipe-program/runner.ts";
import { runStoredProgram } from "../lib/ingestion/recipe-program/stored-verification.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import {
  storeApprovedProgramControl,
  readApprovedProgramControl,
} from "../lib/ingestion/recipes/capture-store.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
} from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import { storedRows } from "../tests/support/stored-rows.mjs";
import { relayLineupRequest } from "./lineup-review-relay.mjs";
import { executeProgramRepair } from "./program-repair-command.mjs";

const mode = process.argv[2];
if (
  !["--full", "--smoke"].includes(mode) ||
  process.argv.length !== 3 ||
  process.platform !== "linux"
)
  throw new Error("Run on Linux with --full (50 MiB) or --smoke (20 KiB)");
const bytes = mode === "--full" ? PROGRAM_PAGE_BYTES : 4096;
const now = "2026-01-01T00:00:00.000Z";
const clock = () => Date.parse(now);
const origin = "https://example.test";
const routes = Array.from({ length: 4 }, (_, i) => ({ path: "/page-" + (i + 1), format: "html" }));
const binding = recipeBinding.parse({
  version: 1,
  revision: 1,
  bindingId: "benchmark",
  editionYear: 2027,
  programCpuMs: 1500,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
  pageSequence: {
    routes,
    maxPages: 6,
    discovery: `function parse({documents}) {
      return { next: documents.length === 1 ? [1,2,3,4].map(i=>({parent:0,path:"/page-"+i})) : [] };
    }`,
  },
});
const recipe = {
  version: 2,
  revision: 1,
  recipeId: "benchmark",
  engine: RECIPE_PROGRAM_ENGINE,
  source: "function parse({documents}) {return {lengths:documents.map(d=>d.body.length)}}",
  verification: "function parse({documents}) {return {ends:documents.map(d=>d.body.slice(-2))}}",
};
const draft = { binding, recipe, revision: 1, programSha256: sha256Text(recipe.source) };
const scope = { actorId: "fixture", sourceId: "fixture", draft };
let stored;
let bodies;
const database = storedRows(
  {
    ImporterRecipeCaptureRun: {
      rows: () => [stored],
      create: async (run) => (stored = { ...run, id: "fixture", draft, pin: null }),
    },
    ImporterRecipeCaptureBody: {
      rows: () => bodies.toReversed(),
      createAll: async (rows) => (bodies = rows),
    },
  },
  () => [{ charged: 0, sourceCharged: 0 }],
);

function page(url) {
  const marker = url === origin + "/" ? "/0" : "/" + url.at(-1);
  // Cross slot boundaries inside multibyte text and exercise worst-case JSON escaping.
  const character = marker === "/1" ? "é" : "\u0001";
  return character.repeat((bytes - 2) / Buffer.byteLength(character)) + marker;
}

function repairRoundTrip(documents) {
  const event = {
    kind: "recipe",
    profile: "program-repair",
    notice: "parser_error",
    eventId: "a".repeat(64),
    sourceId: "fixture",
    attemptId: "8425af65-1931-4218-8518-1e906548f177",
    failureAuditId: "failure",
  };
  const request = { operation: "inspectProgramRepairEvent", event };
  const artifact = (text) => ({ text, sha256: sha256Text(text) });
  const vector = documents.map(({ stepId, url, format, observedAt, body }) => [
    stepId,
    url,
    format,
    observedAt,
    sha256Text(body),
  ]);
  const sample = {
    ...artifact(documents[0].body),
    observedAt: now,
    sequenceSha256: sha256Text(JSON.stringify(vector)),
    extraDocuments: documents
      .slice(1)
      .map(({ stepId: role, body, ...meta }) => ({ ...meta, role, ...artifact(body) })),
  };
  const response = {
    status: "readyDocuments",
    caseId: "fixture",
    eventId: event.eventId,
    sourceUrl: origin + "/",
    editionYear: 2027,
    generation: 1,
    revision: 1,
    program: artifact(recipe.source),
    pageSequence: { maxPages: 6, routes },
    healthy: sample,
    failed: sample,
  };
  const echo = (value) => {
    const stdout = repairResponseJson(value);
    assert(Buffer.byteLength(stdout) <= REPAIR_RESPONSE_BYTES);
    return { status: 0, stdout };
  };
  const result = executeProgramRepair("mock", [], request, () =>
    echo(relayLineupRequest(request, () => echo(response))),
  );
  assert.equal(result.healthy.sequenceSha256, sample.sequenceSha256);
  assert.equal(result.failed.sequenceSha256, sample.sequenceSha256);
}

let peakKiB = 0;
function sampleMemory() {
  let total = process.memoryUsage.rss() / 1024;
  const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim();
  for (const pid of children.split(/\s+/).filter(Boolean)) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      total += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
    }
  }
  peakKiB = Math.max(peakKiB, total);
}
const start = performance.now();
const timer = setInterval(sampleMemory, 25);
try {
  const acquire = createProgramAcquirer(
    async (url) =>
      new Response(page(url), {
        headers: { "content-type": "text/html" },
      }),
    createLocalRecipeOriginBudget(clock),
    clock,
  );
  const { captures, acquisition, failures } = await acquire(binding);
  assert.deepEqual(failures, []);
  assert.equal(captures.length, 5);
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  const run = await storeApprovedProgramControl(database, scope, captures, acquisition, now, proof);
  const slots = bodies.map((row) => row.body.length);
  assert.deepEqual(slots, mode === "--full" ? [17_476_267, 17_476_267, 17_476_266] : [20_480]);
  const control = await readApprovedProgramControl(
    database,
    {
      ...scope,
      id: run.id,
      manifestSha256: run.manifestSha256,
      expiresAt: run.expiresAt.toISOString(),
    },
    now,
  );
  assert(control);
  const input = programCaptureInput(binding, control.captures, control.chainProof);
  for (const doc of input.documents) assert.equal(sha256Text(doc.body), sha256Text(page(doc.url)));
  const { result, verification } = await runStoredProgram(draft, input);
  assert.equal(result.status, "parsed");
  assert.equal(verification?.status, "parsed");
  assert.deepEqual(
    result.value.lengths,
    input.documents.map((d) => d.body.length),
  );
  assert.deepEqual(verification.value.ends, ["/0", "/1", "/2", "/3", "/4"]);
  if (mode === "--full") {
    assert.equal(bytes * 5, PROGRAM_INPUT_BYTES);
    const extra = { ...input.documents[0], stepId: "page-5", url: origin + "/page-5", body: "!" };
    const run = runnerForBinding({
      ...binding,
      pageSequence: {
        ...binding.pageSequence,
        routes: [...routes, { path: "/page-5", format: "html" }],
      },
    });
    const rejected = await run(recipe.source, { ...input, documents: [...input.documents, extra] });
    assert.deepEqual(rejected, { status: "failed", reason: "invalidInput" });
  }
  repairRoundTrip(input.documents);
  sampleMemory();
  console.log(
    JSON.stringify({
      node: process.version,
      mode,
      inputBytes: bytes * 5,
      elapsedMs: Math.round(performance.now() - start),
      sampledTreePeakKiB: Math.ceil(peakKiB),
      hostPeakKiB: process.resourceUsage().maxRSS,
      slots,
    }),
  );
} finally {
  clearInterval(timer);
}
