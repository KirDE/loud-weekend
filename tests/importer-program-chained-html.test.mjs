import assert from "node:assert/strict";
import test from "node:test";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { previewRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
} from "../lib/ingestion/recipes/program-captures.ts";
import { prepareProgramSelection } from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://festival.example.test";
const paths = ["/edition/", "/updates/", "/updates/first-announcement/"];
const urls = paths.map((path) => origin + path);
const entry = '<main><a href="/updates/">Updates</a></main>';
const news = `<main><a href="/updates/archived/">Earlier edition</a>
  <a data-edition="2027" href="${paths[2]}">Announcement</a></main>`;
const article = "<article><h1>New announcement</h1></article>";
const headers = { "content-type": "text/html;charset=UTF-8" };
const releaseDate = Date.parse("2026-12-10T01:00:00.000Z");
const checkedAt = new Date(releaseDate + 10_000).toISOString();
const expiresAt = new Date(releaseDate + 80_000).toISOString();
const bindingInput = {
  version: 1,
  bindingId: "chained-html",
  revision: 1,
  origin,
  entryPath: paths[0],
  editionYear: 2027,
  documentPaths: paths.slice(0, 2),
  linkedHtmlChain: {
    first: {
      kind: "pinnedLink",
      role: "updates",
      selector: "a",
      scope: "main",
      targetPath: paths[1],
    },
    second: {
      role: "announcement",
      selector: "a",
      scope: "main",
      pathPrefix: "/updates/",
      discovery: `function parse({documents: [news], editionYear}) {
        const route = new RegExp('data-edition="' + editionYear + '" href="([^"]+)"').exec(news.body);
        return { path: route?.[1] ?? null };
      }`,
    },
  },
};
const recipe = {
  version: 2,
  recipeId: bindingInput.bindingId,
  revision: 1,
  engine: RECIPE_PROGRAM_ENGINE,
  source: `function parse({documents}) {
    return { roles: documents.map(({stepId}) => stepId), article: documents[2].body };
  }`,
};

function fixture(pages = [entry, news, article]) {
  let time = releaseDate;
  const now = () => time++;
  const calls = [];
  const acquire = createProgramAcquirer(
    async (url, options) => {
      calls.push({ url, ...options });
      const body = pages[urls.indexOf(url)];
      assert.ok(body !== undefined, "Unbound request must never reach the test transport");
      return body instanceof Response ? body : new Response(body, { headers });
    },
    createLocalRecipeOriginBudget(now),
    now,
  );
  return { calls, acquire };
}

test("the captured first hop supplies the single chooser input and sealed same-origin child", async () => {
  const binding = recipeBinding.parse(bindingInput);
  const f = fixture();
  const collected = await f.acquire(binding);
  const { captures, acquisition } = collected;
  assert.deepEqual(collected.failures, []);
  assert.deepEqual(
    f.calls.map(({ url }) => url),
    urls,
  );
  assert.ok(
    f.calls.every(({ signal, redirect }) => signal === f.calls[0].signal && redirect === "manual"),
  );
  assert.deepEqual(f.calls[1].linkedHtmlParent, captures[0]);
  assert.deepEqual(f.calls[2].linkedHtmlParent, captures[1]);
  const chainProof = await proveProgramHtmlChainCaptures(binding, captures);
  const input = programCaptureInput(binding, captures, chainProof);
  const result = await runRecipeProgram(recipe.source, input);
  assert.deepEqual(result, {
    status: "parsed",
    value: { roles: ["entry", "updates", "announcement"], article },
  });
  const sealed = prepareProgramCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
    undefined,
    chainProof,
  );
  assert.equal(sealed.manifest.version, 3);
  assert.deepEqual(sealed.manifest.linkedHtml, [
    { role: "updates", outcome: "approved", url: urls[1] },
    { role: "announcement", outcome: "approved", url: urls[2] },
  ]);
  assert.deepEqual(
    sealed.manifest.documents.map(({ url }) => url),
    urls,
  );
  const replayProof = await proveProgramHtmlChainCaptures(binding, sealed.captures);
  const replay = verifySealedProgramCaptures(
    binding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    sealed.captures,
    checkedAt,
    undefined,
    replayProof,
  );
  assert.equal(replay.status, "verified");
  assert.deepEqual(replay.captures, captures);

  const preview = await previewRecipeDraft(
    {
      importerRecipeDraft: {
        async findUnique() {
          return { binding, recipe, revision: 1, editionId: "example" };
        },
      },
    },
    { sourceId: "example", revision: 1 },
    captures,
  );
  const { programSha256, ...output } = preview;
  assert.match(programSha256, /^[0-9a-f]{64}$/u);
  assert.deepEqual(output, result);
  assert.deepEqual(await prepareProgramSelection({ binding }, null, {}, [], null, checkedAt), {
    status: "blocked",
    reason: "Executable recipe with chained HTML requires reviewed activation support",
  });
});

test("no continuation from invalid or paused parents, a withheld route or non-HTML response", async () => {
  const binding = recipeBinding.parse(bindingInput);
  for (const [pages, callCount, failure] of [
    [
      [entry.replace("href=", "hidden href="), news, article],
      1,
      { reason: "linkEvidence", stepId: "updates" },
    ],
    [
      [entry, news.replace("2027", "2026"), article],
      2,
      { reason: "linkEvidence", stepId: "announcement" },
    ],
    [
      [entry, news.replace("<a data-edition", "<a hidden data-edition"), article],
      2,
      { reason: "linkEvidence", stepId: "announcement" },
    ],
    [
      [entry, news.replace(paths[2], "https://other.example.test/updates/foreign/"), article],
      2,
      { reason: "linkEvidence", stepId: "announcement" },
    ],
    [
      [entry, news, new Response("wrong", { headers: { "content-type": "text/plain" } })],
      3,
      { reason: "unexpectedContentType", stepId: "announcement" },
    ],
  ]) {
    const f = fixture(pages);
    assert.deepEqual(await f.acquire(binding), {
      captures: [],
      acquisition: [],
      failures: [failure],
    });
    assert.equal(f.calls.length, callCount);
  }
  const paused = fixture([
    entry,
    new Response(null, { status: 429, headers: { "retry-after": "9" } }),
    article,
  ]);
  const first = await paused.acquire(binding);
  assert.deepEqual(first.failures, [{ reason: "http", status: 429, stepId: "updates" }]);
  assert.equal((await paused.acquire(binding)).failures[0].reason, "originPaused");
  assert.equal(paused.calls.length, 2);
});

test("sealing and replay fail on changed route, exact body, chronology or acquisition receipt", async () => {
  const binding = recipeBinding.parse(bindingInput);
  const { captures, acquisition } = await fixture().acquire(binding);
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  assert.throws(() => prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition));
  const sealed = prepareProgramCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
    undefined,
    proof,
  );
  const mutable = [...captures];
  mutable[1] = { ...captures[1], body: captures[1].body.replace(paths[2], "/updates/archived/") };
  await assert.rejects(proveProgramHtmlChainCaptures(binding, mutable), /cannot prove/);
  mutable[1] = { ...captures[1], body: captures[1].body + "<!-- edited bytes -->" };
  assert.throws(
    () => programCaptureInput(binding, mutable, proof),
    /exact chained HTML discovery proof/,
  );
  const newProof = await proveProgramHtmlChainCaptures(binding, mutable);
  const invalid = verifySealedProgramCaptures(
    binding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    mutable,
    checkedAt,
    undefined,
    newProof,
  );
  assert.equal(invalid.status, "invalid");
  mutable[1] = { ...captures[1], observedAt: "2026-12-09T01:00:00.000Z" };
  await assert.rejects(proveProgramHtmlChainCaptures(binding, mutable), /cannot prove/);
  const changedReceipt = [...acquisition];
  changedReceipt[2] = { ...acquisition[2], finalUrl: urls[1] };
  assert.throws(
    () =>
      prepareProgramCaptureSet(
        binding,
        recipe,
        captures,
        expiresAt,
        changedReceipt,
        undefined,
        proof,
      ),
    (error) => error.issues?.some(({ path }) => path[0] === "documents" && path[1] === 2),
  );
});

test("chained discovery signs the same binding snapshot that the chooser used", async () => {
  const binding = recipeBinding.parse(bindingInput);
  const reviewedBinding = structuredClone(binding);
  const { captures, acquisition } = await fixture().acquire(binding);
  const pending = proveProgramHtmlChainCaptures(binding, captures);
  binding.linkedHtmlChain.second.discovery =
    'function parse() { return { path: "/updates/archived/" }; }';
  const proof = await pending;

  assert.throws(
    () =>
      prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition, undefined, proof),
    /exact chained HTML discovery proof/,
  );
  const input = programCaptureInput(reviewedBinding, captures, proof);
  assert.equal(input.documents[2].url, urls[2]);
  await assert.rejects(proveProgramHtmlChainCaptures(binding, captures), /cannot prove/);
});

test("the native request rejects a chained child without its exact active parent before DNS", async () => {
  const binding = recipeBinding.parse(bindingInput);
  const { captures } = await fixture().acquire(binding);
  let dnsCalls = 0;
  const native = createNativeRecipeRequest(binding, async () => {
    dnsCalls++;
    return [];
  });
  const signal = new AbortController().signal;
  for (const [url, linkedHtmlParent] of [
    [urls[2], undefined],
    [urls[2], captures[0]],
    [urls[1], captures[1]],
    [urls[2] + "?query", captures[1]],
  ])
    await assert.rejects(
      native(url, { signal, linkedHtmlParent }),
      /outside its registered binding/,
    );
  assert.equal(dnsCalls, 0);
});
