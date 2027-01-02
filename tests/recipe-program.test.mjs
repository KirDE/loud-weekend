import { PROGRAM_PAGE_BYTES } from "../lib/ingestion/program-budgets.ts";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";
import { storedRows } from "./support/stored-rows.mjs";
import { parsePlace } from "./support/browser-parser.ts";
import {
  MAX_RECIPE_PROGRAM_BYTES,
  MAX_RECIPE_PROGRAM_OUTPUT_BYTES,
  RECIPE_PROGRAM_ENGINE,
  recipeProgramDeadline,
  runRecipeProgram,
  runnerForBinding,
} from "../lib/ingestion/recipe-program/runner.ts";
import { runStoredRecipeVerification } from "../lib/ingestion/recipe-program/stored-verification.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { validateStoredRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { createPostgresRecipeOriginBudget } from "../lib/ingestion/recipes/postgres-origin-budget.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import {
  prepareProgramSelection,
  programPairSha256,
  programSelectionEvidence,
  programSelectionTarget,
} from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const editionYear = 2027;
const document = {
  stepId: "main",
  url: "https://festival.example.test/edition/",
  format: "html",
  observedAt: "2026-12-09T14:00:00.000Z",
  body: "<article>Opening act</article>",
};
const input = { editionYear, documents: [document] };
const failed = (reason) => ({ status: "failed", reason });
const parsed = (value) => ({ status: "parsed", value });

const interval = { startDate: "2027-06-04", endDate: "2027-06-05" };
const entry = { ...document, stepId: "entry" };
const admission = {
  ...document,
  stepId: "admission",
  url: "https://festival.example.test/edition/tickets/",
  observedAt: "2026-12-09T14:00:01.000Z",
};
const localProof = `function build(input) {
  const [document] = input.documents;
  if(input.documents.length !== 1) return {status:"withheld"};
  const {stepId:role,url,observedAt} = document;
  const interval = ${JSON.stringify(interval)};
  const facts = role === "entry" ? interval : {ticketsUrl:url,ticketStatus:"available"};
  return {status:"confirmed",editionYear:input.editionYear,interval,documents:[{role,url,observedAt}],
    claims:Object.entries(facts).map(([field,value])=>({role,field,value,excerpt:String(value)}))};
}`;

test("stored role executions authenticate the sealed capture and well-defined common interval", async () => {
  const documents = [entry, admission];
  const verificationExecution = "perDocument";
  const run = (change = "") =>
    runStoredRecipeVerification(
      {
        verification:
          localProof +
          `function parse(input) { const result=build(input); ${change} return result; }`,
        verificationExecution,
      },
      { editionYear, documents },
    );
  const healthy = await run();
  assert.equal(healthy.status, "parsed");
  assert.deepEqual(
    healthy.value.documents,
    documents.map(({ stepId: role, url, observedAt }) => ({
      role,
      url,
      observedAt,
    })),
  );
  assert.deepEqual(
    healthy.value.claims.map(({ field }) => field),
    ["startDate", "endDate", "ticketsUrl", "ticketStatus"],
  );
  assert(!("interval" in healthy.value));
  for (const change of [
    'if(input.documents[0].stepId !== "entry") result.documents[0].role="entry";',
    'result.documents[0].url="https://example.test/other/";',
    'result.documents[0].observedAt="2026-12-09T14:00:10.000Z";',
    "result.editionYear=2028;",
    'if(input.documents[0].stepId !== "entry") result.claims[0].role="entry";',
    'if(input.documents[0].stepId !== "entry") result.interval=null;',
    'if(input.documents[0].stepId !== "entry") result.artistListMode="additive";',
  ]) {
    assert.deepEqual(await run(change), failed("invalidOutput"), change);
  }
  for (const change of [
    'if(input.documents[0].stepId !== "entry") {result.claims=[];result.interval=null;}',
    'if(input.documents[0].stepId !== "entry") result.interval.endDate="2027-06-06";',
  ]) {
    const warning = await run(change);
    assert.equal(warning.status, "parsed");
    assert.equal(warning.value.claims.length, 2);
  }
  assert.deepEqual(
    await runRecipeProgram(
      localProof + "function parse(input){return build(input)}",
      { editionYear, documents: [entry] },
      performance.now() - 1,
    ),
    failed("resourceLimit"),
  );
});

test("the guest receives exact bodies including embedded NUL, BOM and supplementary characters", async () => {
  const body = "\uFEFFé\0🎼\n!";
  const source =
    "function parse({documents:[d]}) { return {codes:Array.from(d.body,c=>c.codePointAt(0))}; }";
  const result = await runRecipeProgram(source, {
    editionYear,
    documents: [{ ...document, body }],
  });
  assert.deepEqual(result, parsed({ codes: Array.from(body, (c) => c.codePointAt(0)) }));
});

test("the worker allows more than 1500 ms and interrupts at 5000 ms of combined CPU", async () => {
  // Give the real QuickJS interrupt handler deterministic CPU readings on fast and slow hosts.
  async function runAt(user, system) {
    const clock = `process.cpuUsage = () => ({user: ${user}, system: ${system}})`;
    const worker = fork(new URL("../lib/ingestion/recipe-program/worker.ts", import.meta.url), {
      execArgv: ["--import", "data:text/javascript," + encodeURIComponent(clock)],
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    const closed = once(worker, "close");
    try {
      const message = once(worker, "message");
      worker.send({
        source: "function parse(){let n=0; while(n<100000) n++; return {n}}",
        compatibility: "",
        observedAt: Date.parse(document.observedAt),
        input,
      });
      const [result] = await Promise.race([message, closed]);
      return result;
    } finally {
      worker.kill("SIGKILL");
      await closed;
    }
  }
  assert.deepEqual(await runAt(4_000_000, 999_999), parsed({ n: 100000 }));
  assert.deepEqual(await runAt(4_000_000, 1_000_000), failed("resourceLimit"));
});

test("the shared deadline allows three verifier roles and remains bounded", async () => {
  const start = performance.now();
  const deadline = recipeProgramDeadline();
  assert(deadline >= start + 30_000);
  assert(deadline <= performance.now() + 30_000);
  assert.deepEqual(
    await runRecipeProgram("function parse(){return {}}", input, start),
    failed("resourceLimit"),
  );
});

test("the registered CPU setting stays pinned to its verified program pair", async () => {
  const binding = {
    version: 1,
    bindingId: "cpu",
    revision: 1,
    editionYear,
    origin: new URL(entry.url).origin,
    entryPath: new URL(entry.url).pathname,
    documentPaths: [new URL(entry.url).pathname],
  };
  const recipe = {
    version: 2,
    recipeId: "cpu",
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: "function parse(){return {ok:true}}",
    verification: 'function parse(){return {status:"withheld"}}',
  };
  const original = validateStoredRecipeDraft(binding, recipe);
  const extended = validateStoredRecipeDraft({ ...binding, programCpuMs: 1500 }, recipe);
  assert.notEqual(programPairSha256(original), programPairSha256(extended));
  assert.throws(() =>
    validateStoredRecipeDraft(extended.binding, { ...recipe, verification: undefined }),
  );
  for (const programCpuMs of [0, 600, 1501, "1500", null])
    assert.throws(() => validateStoredRecipeDraft({ ...binding, programCpuMs }, recipe));
  const run = runnerForBinding(extended.binding);
  assert.deepEqual(await run(recipe.source, input), parsed({ ok: true }));
  assert.deepEqual(await run(recipe.source, input, 0), failed("resourceLimit"));
  assert.deepEqual(
    await runStoredRecipeVerification(recipe, input, extended.binding),
    parsed({ status: "withheld" }),
  );
});

test("reviewed single-entry role proof reaches native selection without admission authority", async () => {
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: "fixture",
    revision: 1,
    editionYear,
    origin: new URL(entry.url).origin,
    entryPath: new URL(entry.url).pathname,
    documentPaths: [new URL(entry.url).pathname],
  });
  const source = { festivalSlug: "fixture", sourceUrl: entry.url, editionYear };
  const recipe = {
    version: 2,
    recipeId: "fixture",
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `function parse({documents:[entry]}) {
      const facts = ${JSON.stringify(interval)};
      return {candidate:{schemaVersion:1, festivalSlug:"fixture", sourceUrl:entry.url, fetchedAt:entry.observedAt,
        ...facts, observedEditionYears:[2027], warnings:[], evidence:Object.keys(facts).map(field=>({
          field,sourceUrl:entry.url,observedAt:entry.observedAt,
        })),
      }};
    }`,
    verification: localProof + "function parse(input){return build(input)}",
    verificationExecution: "perDocument",
  };
  const draft = { ...validateStoredRecipeDraft(binding, recipe), editionId: "fixture" };
  const { stepId: _, ...capture } = entry;
  const acquisition = [
    {
      requestedUrl: entry.url,
      finalUrl: entry.url,
      redirects: [],
      status: 200,
      contentType: "text/html",
    },
  ];
  const expiresAt = "2026-12-09T15:00:00.000Z";
  const baseline = { version: 4 };
  const sealed = prepareProgramCaptureSet(binding, recipe, [capture], expiresAt, acquisition);
  const output = await runRecipeProgram(recipe.source, { editionYear, documents: [entry] });
  assert.equal(output.status, "parsed");
  const evidence = {
    version: 1,
    profile: "candidate",
    registrationAuditId: "registered",
    authorityAuditId: "approved",
    programSha256: draft.programSha256,
    manifestSha256: sealed.sha256,
    outputSha256: jsonDigest(output.value),
    baselineSha256: jsonDigest(baseline),
    expiresAt,
    acquisition,
    allowedFields: ["startDate", "endDate"],
    evidenceAuthority: {
      storedVerification: {
        sha256: sha256Text(recipe.verification),
        documentRoles: { startDate: "entry", endDate: "entry" },
      },
    },
  };
  assert(programSelectionEvidence.safeParse(evidence).success);
  const target = { revision: 1, programEvidence: evidence, captures: [capture] };
  assert(programSelectionTarget.safeParse(target).success);
  for (const captures of [
    [capture, capture],
    [{ ...capture, format: "json" }],
    [{ ...capture, body: "x".repeat(PROGRAM_PAGE_BYTES + 1) }],
  ])
    assert(!programSelectionTarget.safeParse({ ...target, captures }).success);
  const select = (draft, approval) =>
    prepareProgramSelection(draft, approval, source, [capture], baseline, entry.observedAt);
  assert.equal((await select(draft, evidence)).status, "verified");
  assert.equal(
    (await select({ ...draft, recipe: { ...recipe, verificationExecution: undefined } }, evidence))
      .status,
    "blocked",
  );
  assert.equal(
    (
      await select(draft, {
        ...evidence,
        evidenceAuthority: { storedVerification: { sha256: sha256Text(recipe.verification) } },
      })
    ).status,
    "blocked",
  );
  assert.throws(() => validateStoredRecipeDraft(binding, { ...recipe, verification: undefined }));
});

test("the origin slot outlives program acquisition", async () => {
  const leases = [];
  const database = storedRows({}, ([_origin, owner, initial, updatedOwner, renewal]) => {
    assert.equal(owner, updatedOwner);
    leases.push([initial, renewal]);
    return { affectedRows: 1 };
  });
  const origin = new URL(document.url).origin;
  await createPostgresRecipeOriginBudget(database)(origin);
  assert.deepEqual(leases, [[70_000, 70_000]]);
});

test("native program acquisition reuses the bounded origin lease and exact registered routes", async () => {
  const origin = "https://festival.example.test";
  const binding = {
    version: 1,
    bindingId: "fixture",
    revision: 1,
    editionYear,
    origin,
    entryPath: "/edition/",
    documentPaths: ["/edition/", "/lineup.json"],
  };
  const now = () => Date.parse(document.observedAt);
  const budget = createLocalRecipeOriginBudget(now);
  const requests = [];
  const acquire = createProgramAcquirer(
    async (url, { redirect }) => {
      assert.equal(redirect, "manual");
      requests.push(url);
      if (url.endsWith(".json")) return Response.json({ title: "Opening act" });
      return new Response(document.body, {
        headers: { "content-type": "text/html;charset=UTF-8" },
      });
    },
    budget,
    now,
  );
  await assert.rejects(acquire(binding, origin + "/unapproved/"), /outside.*bound/);
  assert.deepEqual(requests, []);
  const entry = await acquire(binding);
  assert.equal(entry.captures[0].format, "html");
  assert.equal(entry.captures[0].observedAt, document.observedAt);
  assert.deepEqual(entry.acquisition[0].redirects, []);
  const child = await acquire(binding, origin + "/lineup.json");
  assert.equal(child.captures[0].format, "json");
  assert.deepEqual(requests, [origin + "/edition/", origin + "/lineup.json"]);
  const redirect = createProgramAcquirer(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: origin + "/lineup.json" },
      }),
    budget,
    now,
  );
  assert.deepEqual((await redirect(binding)).failures, [
    { reason: "http", status: 302, stepId: "entry" },
  ]);
  const claim = await budget(origin);
  assert("finish" in claim);
  try {
    assert.deepEqual((await acquire(binding)).failures, [
      { reason: "originBusy", stepId: "entry" },
    ]);
  } finally {
    await claim.finish();
  }
});

test("direct entries share one budget and keep their original binding and seal", async () => {
  const origin = "https://festival.example.test";
  const defaultBinding = {
    version: 1,
    bindingId: "fixture",
    revision: 1,
    editionYear,
    origin,
    entryPath: "/edition/",
    documentPaths: ["/edition/"],
  };
  const binding = { ...defaultBinding, entryMaxBytes: PROGRAM_PAGE_BYTES };
  const recipe = {
    version: 2,
    recipeId: "fixture",
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: "function parse({ documents }) { return { length: documents[0].body.length }; }",
  };
  const body = "ä".repeat(PROGRAM_PAGE_BYTES / 2);
  const clock = () => Date.parse(document.observedAt);
  const response = (content, type = "text/html") =>
    createProgramAcquirer(
      async () => new Response(content, { headers: { "content-type": type } }),
      createLocalRecipeOriginBudget(clock),
      clock,
    );
  const legacy = { ...defaultBinding, entryMaxBytes: 1_048_576 };
  const full = "é".repeat(524_288);
  for (const scope of [defaultBinding, { ...defaultBinding, entryMaxBytes: 2_097_152 }, legacy]) {
    const { captures, acquisition, failures } = await response(full)(scope);
    assert.deepEqual(failures, []);
    const sealed = prepareProgramCaptureSet(
      scope,
      recipe,
      captures,
      "2026-12-10T14:00:00.000Z",
      acquisition,
    );
    assert.equal(sealed.manifest.documents[0].maxBytes, scope.entryMaxBytes);
    if (scope === legacy) {
      // The original V3 field order includes the explicit 1 MiB declaration.
      assert.equal(
        sealed.manifest.pairSha256,
        "26ceb3bda313679e36170242304ac5843cacfbfae113b23d5f7db9be91e69b2b",
      );
      assert.equal(
        sealed.sha256,
        "0ff75bfbcb11062ba05fffac71b8625565e9b6d975918b34d02eafa5cb35a7f7",
      );
    }
    const replay = (target) =>
      verifySealedProgramCaptures(
        target,
        recipe,
        sealed.sha256,
        sealed.manifest,
        captures,
        document.observedAt,
      );
    assert.equal(replay(scope).status, "verified");
    assert.equal(replay(binding).status, "invalid");
    const next = await response(full + "!")(scope);
    assert.deepEqual(next.failures, []);
    if (scope !== legacy) continue;
    const larger = prepareProgramCaptureSet(
      legacy,
      recipe,
      next.captures,
      sealed.manifest.expiresAt,
      next.acquisition,
    );
    assert.equal(larger.manifest.pairSha256, sealed.manifest.pairSha256);
    assert.equal(larger.manifest.documents[0].maxBytes, legacy.entryMaxBytes);
    assert.equal(larger.manifest.documents[0].bytes, 1_048_577);
    const replayLarger = (manifest) =>
      verifySealedProgramCaptures(
        legacy,
        recipe,
        sha256Text(JSON.stringify(manifest)),
        manifest,
        next.captures,
        document.observedAt,
      );
    assert.equal(replayLarger(larger.manifest).status, "verified");
    const tampered = structuredClone(larger.manifest);
    tampered.documents[0].maxBytes = PROGRAM_PAGE_BYTES;
    assert.equal(replayLarger(tampered).status, "invalid");
    assert.equal((await response(full + full)(legacy)).captures[0].body.length, full.length * 2);
    assert.equal((await response(body + "!")(legacy)).failures[0].reason, "bodyTooLarge");
  }
  const acquire = response(body);
  assert.deepEqual((await acquire(defaultBinding)).failures, []);
  assert.equal((await response(body + "!")(defaultBinding)).failures[0].reason, "bodyTooLarge");
  assert.equal(
    (await response(body, "application/json")(binding)).failures[0].reason,
    "unexpectedContentType",
  );
  assert.equal(
    (await response("x".repeat(PROGRAM_PAGE_BYTES + 1))(binding)).failures[0].reason,
    "bodyTooLarge",
  );
  assert.equal(
    recipeBinding.safeParse({
      ...binding,
      documentPaths: ["/edition/", "/other/"],
    }).success,
    false,
  );
  await assert.rejects(acquire(binding, origin + "/other/"), /outside.*bound/);

  const { captures, acquisition, failures } = await acquire(binding);
  assert.deepEqual(failures, []);
  assert.equal(captures[0].body, body);
  const expiresAt = "2026-12-10T14:00:00.000Z";
  const now = "2026-12-09T14:01:00.000Z";
  const ordinary = prepareProgramCaptureSet(
    defaultBinding,
    recipe,
    captures,
    expiresAt,
    acquisition,
  );
  assert.equal(ordinary.manifest.documents[0].maxBytes, undefined);
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  assert.equal(sealed.manifest.documents[0].maxBytes, PROGRAM_PAGE_BYTES);
  const replay = (manifest, input = sealed.captures, effectiveBinding = binding) =>
    verifySealedProgramCaptures(
      effectiveBinding,
      recipe,
      sha256Text(JSON.stringify(manifest)),
      manifest,
      input,
      now,
    );
  const verified = replay(sealed.manifest);
  assert.equal(verified.status, "verified");
  assert.deepEqual(verified.captures, captures);
  assert.deepEqual(
    await runnerForBinding(binding)(recipe.source, programCaptureInput(binding, verified.captures)),
    parsed({ length: body.length }),
  );
  assert.deepEqual(
    await runnerForBinding(legacy)(recipe.source, programCaptureInput(legacy, verified.captures)),
    parsed({ length: body.length }),
  );
  const tampered = structuredClone(sealed.manifest);
  delete tampered.documents[0].maxBytes;
  assert.equal(replay(tampered).status, "invalid");
  assert.equal(replay(sealed.manifest, undefined, defaultBinding).status, "invalid");
  assert.equal(
    replay(sealed.manifest, [{ ...captures[0], body: body.replace("ä", "ö") }]).status,
    "invalid",
  );
  const selected = await prepareProgramSelection(
    { binding, recipe, programSha256: sealed.manifest.programSha256 },
    {},
    { sourceUrl: document.url, editionYear },
    captures,
    { version: 4 },
    now,
  );
  assert.equal(selected.status, "blocked");
  assert.match(JSON.stringify(selected), /larger entry requires reviewed activation/);
});

test("four ordinary documents fit the guest and an entry grant cannot be transferred", async () => {
  const source = "function parse({documents}) { return {count: documents.length}; }";
  const documents = Array.from({ length: 4 }, (_, index) => ({
    ...document,
    stepId: "page-" + index,
    url: document.url + index,
    body: "é".repeat(524_288),
  }));
  assert.deepEqual(
    await runRecipeProgram(source, { editionYear, documents }),
    parsed({ count: 4 }),
  );
  const binding = {
    origin: new URL(entry.url).origin,
    entryPath: new URL(entry.url).pathname,
    entryMaxBytes: 1_048_576,
  };
  const full = { ...entry, body: "a".repeat(PROGRAM_PAGE_BYTES) };
  const run = (documents) => runnerForBinding(binding)(source, { editionYear, documents });
  assert.deepEqual(await run([full]), parsed({ count: 1 }));
  for (const change of [
    { stepId: "other" },
    { url: entry.url + "elsewhere" },
    { format: "text" },
    { body: full.body + "!" },
  ])
    assert.deepEqual(await run([{ ...full, ...change }]), failed("invalidInput"));
  assert.deepEqual(await run([full, admission]), failed("invalidInput"));
  assert.deepEqual(
    await runRecipeProgram(source, { editionYear, documents: [full] }),
    parsed({ count: 1 }),
  );
});

test("native program captures seal exact code, binding and body before any program runs", () => {
  const { stepId, ...capture } = document;
  assert.equal(stepId, "main");
  const binding = {
    version: 1,
    bindingId: "fixture",
    revision: 1,
    editionYear,
    origin: "https://festival.example.test",
    entryPath: "/edition/",
    documentPaths: ["/edition/"],
  };
  const recipe = {
    version: 2,
    recipeId: "fixture",
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: 'function parse() { throw new Error("test"); }',
  };
  const expiresAt = "2026-12-10T14:00:00.000Z";
  const acquired = {
    requestedUrl: capture.url,
    finalUrl: capture.url,
    redirects: [],
    status: 200,
    contentType: "text/html",
  };
  const now = "2026-12-09T14:01:00.000Z";
  const sealed = prepareProgramCaptureSet(binding, recipe, [capture], expiresAt, [acquired]);
  const verify = (captures, at = now, program = recipe) =>
    verifySealedProgramCaptures(binding, program, sealed.sha256, sealed.manifest, captures, at);
  assert.equal(sealed.manifest.version, 3);
  assert.deepEqual(verify([capture]), {
    status: "verified",
    programSha256: sealed.manifest.programSha256,
    captures: [capture],
  });
  assert.deepEqual(verify([]), { status: "unavailable", reason: "missingDocument" });
  assert.deepEqual(verify([], expiresAt), { status: "unavailable", reason: "expired" });
  for (const altered of [
    { ...capture, body: capture.body.replace("act", "art") },
    { ...capture, observedAt: now },
    { ...capture, format: "json" },
    { ...capture, url: capture.url + "?other" },
    { ...capture, body: null },
  ]) {
    assert.deepEqual(verify([altered]), { status: "invalid" });
  }
  assert.deepEqual(verify([capture, capture]), { status: "invalid" });
  // A JSON column does not keep the order of the keys.
  const reversed = (record) => Object.fromEntries(Object.entries(record).reverse());
  const { manifest, sha256 } = sealed;
  const stored = reversed({ ...manifest, documents: manifest.documents.map(reversed) });
  assert.equal(
    verifySealedProgramCaptures(reversed(binding), reversed(recipe), sha256, stored, [capture], now)
      .status,
    "verified",
  );
  const malformed = { ...capture, body: capture.body + "\uD800" };
  assert.throws(() =>
    prepareProgramCaptureSet(binding, recipe, [malformed], expiresAt, [acquired]),
  );
  assert.deepEqual(verify([], now, { ...recipe, source: recipe.source + " " }), {
    status: "invalid",
  });
  const failure = { status: "failed", reason: "executionFailed" };
  const payload = JSON.stringify(failure);
  const failedRun = prepareProgramCaptureSet(binding, recipe, [capture], expiresAt, [acquired], {
    payload,
    outcome: failure,
  });
  assert.deepEqual(failedRun.manifest.programResult, {
    bytes: Buffer.byteLength(payload, "utf8"),
    sha256: sha256Text(payload),
    outcome: failure,
  });
  const replayFailure = (serialized, at = now) =>
    verifySealedProgramCaptures(
      binding,
      recipe,
      failedRun.sha256,
      failedRun.manifest,
      [capture],
      at,
      serialized,
    );
  assert.deepEqual(replayFailure(payload), {
    status: "verified",
    programSha256: sealed.manifest.programSha256,
    programResult: failure,
    programOutcome: failure,
    captures: [capture],
  });
  assert.deepEqual(replayFailure(payload.replace("executionFailed", "outputTooLarge")), {
    status: "invalid",
  });
  assert.deepEqual(replayFailure(undefined), { status: "unavailable", reason: "missingDocument" });
  assert.deepEqual(replayFailure(payload, expiresAt), { status: "unavailable", reason: "expired" });
  assert.throws(() =>
    prepareProgramCaptureSet(binding, recipe, [capture], expiresAt, [acquired], {
      payload: "not JSON",
      outcome: failure,
    }),
  );
  assert.throws(() =>
    prepareProgramCaptureSet(binding, recipe, [capture], expiresAt, [acquired], {
      payload,
      outcome: { status: "lineup", dateSelector: "html" },
    }),
  );
  assert.throws(() =>
    prepareProgramCaptureSet(binding, recipe, [capture], expiresAt, [
      { ...acquired, finalUrl: capture.url + "different" },
    ]),
  );
});

test("the same engine runs independent script revisions against exact retained document input", async () => {
  assert.equal(RECIPE_PROGRAM_ENGINE, "quickjs-wasm-v1");
  const source = `
    function parse(input) {
      const [html, json] = input.documents;
      return {
        observedEditionYears: [input.editionYear],
        lineup: [/<article>([^<]+)<\\/article>/.exec(html.body)[1]],
        title: JSON.parse(json.body).title,
        evidence: [{field: "lineup", sourceUrl: html.url, observedAt: html.observedAt}]
      };
    }
  `;
  const documents = [
    document,
    { ...document, stepId: "details", format: "json", body: '{"title":"Official announcement"}' },
  ];
  assert.deepEqual(
    await runRecipeProgram(source, { editionYear, documents }),
    parsed({
      observedEditionYears: [editionYear],
      lineup: ["Opening act"],
      title: "Official announcement",
      evidence: [{ field: "lineup", sourceUrl: document.url, observedAt: document.observedAt }],
    }),
  );
  assert.deepEqual(
    await runRecipeProgram(source.replace("lineup: [", 'lineup: ["New act", '), {
      editionYear,
      documents,
    }),
    parsed({
      observedEditionYears: [editionYear],
      lineup: ["New act", "Opening act"],
      title: "Official announcement",
      evidence: [{ field: "lineup", sourceUrl: document.url, observedAt: document.observedAt }],
    }),
  );
});

test("guest globals have no Node, system clock, network, or inherited host state", async () => {
  const code = `
    function parse() {
      const state = typeof previous;
      globalThis.previous = true;
      return {
        state,
        host: [typeof process, typeof fetch, typeof require, typeof Buffer, typeof Deno,
          typeof readFile, typeof XMLHttpRequest, typeof WebAssembly, typeof Math.random,
          typeof setTimeout],
      };
    }
  `;
  const expected = parsed({ state: "undefined", host: Array(10).fill("undefined") });
  assert.deepEqual(await runRecipeProgram(code, input), expected);
  assert.deepEqual(await runRecipeProgram(code, input), expected);
  assert.deepEqual(
    await runRecipeProgram("async function parse() { return {value: 1}; }", input),
    failed("invalidOutput"),
  );
});

test("native guest date operations use the first capture clock instead of real wall time", async () => {
  const source = `
    function parse() {
      class CalendarDate extends Date {}
      return {
        start: new Date().toISOString(),
        now: Date.now(),
        defaultCall: Date() === new Date().toString(),
        prototypeClock: new Date.prototype.constructor().toISOString(),
        typed: new CalendarDate("2027-07-07T10:00:00Z").getUTCFullYear(),
        localOffset: new Date().getTimezoneOffset(),
        utc: Date.UTC(2027, 6, 8),
        parsed: Date.parse("2027-07-08T00:00:00Z")
      };
    }
  `;
  assert.deepEqual(
    await runRecipeProgram(source, input),
    parsed({
      start: document.observedAt,
      now: Date.parse(document.observedAt),
      defaultCall: true,
      prototypeClock: document.observedAt,
      typed: editionYear,
      localOffset: 0,
      utc: Date.UTC(2027, 6, 8),
      parsed: Date.UTC(2027, 6, 8),
    }),
  );
});

test("no result, unsafe object shapes and oversized Unicode output are rejected without guest errors", async () => {
  for (const expression of [
    "undefined",
    "[1, 2]",
    "({detail: undefined})",
    "({detail: Infinity})",
    "({detail: [, 1]})",
    "({get detail() { return 1; }})",
    "({detail: String.fromCharCode(0)})",
    "({[String.fromCharCode(0xd800)]: true})",
    '({["__proto__"]: {flag: true}})',
  ]) {
    assert.deepEqual(
      await runRecipeProgram(`function parse() { return ${expression}; }`, input),
      failed("invalidOutput"),
    );
  }
  assert.deepEqual(
    await runRecipeProgram(
      `function parse() { return { text: "é".repeat(${MAX_RECIPE_PROGRAM_OUTPUT_BYTES / 2}) }; }`,
      input,
    ),
    failed("outputTooLarge"),
  );
  assert.deepEqual(
    await runRecipeProgram('function parse() { return {"🎸": "🎵"}; }', input),
    parsed({ "🎸": "🎵" }),
  );
  assert.deepEqual(
    await runRecipeProgram('function parse() { throw new Error("private fixture data"); }', input),
    failed("executionFailed"),
  );
  assert.deepEqual(await runRecipeProgram("function parse( {", input), failed("invalidProgram"));
});

test("oversized inputs and exhausted runtime resources fail closed without losing the next result", async () => {
  const normal = "function parse() { return { ok: true }; }";
  assert.deepEqual(
    await runRecipeProgram(" ".repeat(MAX_RECIPE_PROGRAM_BYTES + 1), input),
    failed("invalidProgram"),
  );
  assert.deepEqual(
    await runRecipeProgram(normal, { editionYear, documents: [document, document] }),
    failed("invalidInput"),
  );
  assert.deepEqual(
    await runRecipeProgram(normal, {
      editionYear,
      documents: [{ ...document, body: "é".repeat(PROGRAM_PAGE_BYTES / 2) + "!" }],
    }),
    failed("invalidInput"),
  );
  assert.deepEqual(
    await runRecipeProgram("function parse() { while (true) {} }", input),
    failed("resourceLimit"),
  );
  const memory = "function parse() { return { size: new Uint8Array(300 * 1024 * 1024).length }; }";
  assert.deepEqual(await runRecipeProgram(memory, input), failed("executionFailed"));
  assert.deepEqual(await runRecipeProgram(normal, input), parsed({ ok: true }));
});

const placePage =
  "<h1>Edition 2027</h1><address data-point='50.25,15.75'>Old <b>Fortress</b></address>";

test("an existing browser-compatible Cheerio parser can be bundled verbatim into a DB version", async () => {
  const expected = parsePlace(placePage, editionYear);
  assert(expected);
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { parsePlace } from "./tests/support/browser-parser.ts";
        globalThis.parse = (input) => parsePlace(input.documents[0].body, input.editionYear);
      `,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
    },
    bundle: true,
    minify: true,
    write: false,
    platform: "browser",
    format: "iife",
    tsconfigRaw: {},
  });
  const bundle = outputFiles[0].text;
  assert(Buffer.byteLength(bundle) < MAX_RECIPE_PROGRAM_BYTES);
  assert.deepEqual(
    await runRecipeProgram(bundle, { editionYear, documents: [{ ...document, body: placePage }] }),
    parsed(expected),
  );
});

test("the pinned browser preload runs readable parser source with DOM and standard URL support", async () => {
  const parser = await readFile(new URL("./support/browser-parser.ts", import.meta.url), "utf8");
  const { code } = await transform(
    parser
      .replace('import { load } from "cheerio";', "const { load } = cheerio;")
      .replaceAll("export ", ""),
    { loader: "ts" },
  );
  const program =
    code +
    `
    function parse(input) {
      const doc = input.documents[0];
      const relative = new URL("../artists/act?edition=2027", doc.url);
      return {
        ...parsePlace(doc.body, input.editionYear),
        relative: relative.pathname,
        year: relative.searchParams.get("edition"),
        host: new URL("https://música.example.test/").hostname,
        network: typeof fetch
      };
    }
  `;
  assert(Buffer.byteLength(program) < 4000);
  assert.deepEqual(
    await runRecipeProgram(program, { editionYear, documents: [{ ...document, body: placePage }] }),
    parsed({
      ...parsePlace(placePage, editionYear),
      relative: "/artists/act",
      year: "2027",
      host: "xn--msica-7ua.example.test",
      network: "undefined",
    }),
  );
});
