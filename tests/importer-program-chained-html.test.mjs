import assert from "node:assert/strict";
import test from "node:test";
import { serializeCapturedProgramResult } from "../lib/ingestion/recipe-program/protocol.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { runStoredRecipeVerification } from "../lib/ingestion/recipe-program/stored-verification.ts";
import { migrationDigest } from "../lib/ingestion/recipe-migration-parity.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import {
  readApprovedProgramControl,
  readProgramCaptureEvidence,
  RECIPE_WORKER_LABEL,
  storeApprovedProgramControl,
} from "../lib/ingestion/recipes/capture-store.ts";
import { previewRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
} from "../lib/ingestion/recipes/program-captures.ts";
import { programReviewPreview } from "../lib/ingestion/recipes/program-review-preview.ts";
import {
  prepareProgramSelection,
  programSelectionEvidence,
} from "../lib/ingestion/recipes/program-selection.ts";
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
const partialFields = ["lineup", "status", "ticketsUrl", "ticketStatus"];
const sourceIdentity = { sourceUrl: urls[0], festivalSlug: "example-festival", editionYear: 2027 };
const verifiedRecipe = {
  ...recipe,
  source: `function parse({editionYear, documents: [home, news, announcement]}) {
    const roster = [...announcement.body.matchAll(/<li>([^<]+)<\\/li>/g)].map((match) => match[1]);
    const evidence = Object.entries({
      lineup: announcement.url, status: home.url, ticketsUrl: home.url, ticketStatus: home.url,
    }).map(([field, sourceUrl]) => ({field, sourceUrl, observedAt: home.observedAt}));
    return {candidate: {
      schemaVersion: 1, festivalSlug: "example-festival", sourceUrl: home.url, fetchedAt: home.observedAt,
      evidence, warnings: [], observedEditionYears: [editionYear],
      fieldEditionYears: {startDate: [editionYear], lineup: [editionYear]},
      status: "partial", lineupScope: "announcement", artistListMode: "additive",
      lineup: roster, ticketStatus: "available", ticketsUrl: home.url,
      ticketSupplement: {sourceUrl: home.url, ticketUrl: home.url, editionYear},
    }};
  }`,
  verificationExecution: "perDocument",
  verification: `function parse({editionYear, documents: [{body, stepId, url, observedAt}]}) {
    const report = {status: "confirmed", editionYear, interval: null,
      documents: [{role: stepId, url, observedAt}], claims: []};
    function claim(field, value, excerpt) { return {field, value, role: stepId, excerpt}; }
    if (stepId === "updates") return report;
    if (stepId === "entry" && body.includes(">Ordinary admission available<")) {
      report.claims = [claim("ticketsUrl", url, "Ordinary admission available"),
        claim("ticketStatus", "available", "Ordinary admission available")];
      return report;
    }
    if (stepId === "announcement" && body.includes("2027 announced artists") &&
        body.includes("<li>Synthetic Band</li>")) {
      report.claims = [claim("lineup", ["Synthetic Band"], "Synthetic Band"),
        claim("status", "partial", "2027 announced artists")];
      return {...report, artistListMode: "additive", lineupScope: "announcement"};
    }
    return {status: "withheld"};
  }`,
};
const baseline = { version: 4, year: 2027 };
const announcementWitness =
  "<article><h1>2027 announced artists</h1><ul><li>Synthetic Band</li></ul></article>";
const admissionWitness = entry + "<p>Ordinary admission available</p>";

async function scopedFixture(
  currentRecipe = verifiedRecipe,
  pages = [admissionWitness, news, announcementWitness],
) {
  const binding = recipeBinding.parse(bindingInput);
  const { captures, acquisition, failures } = await fixture(pages).acquire(binding);
  assert.deepEqual(failures, []);
  const chainProof = await proveProgramHtmlChainCaptures(binding, captures);
  const input = programCaptureInput(binding, captures, chainProof);
  const result = await runRecipeProgram(currentRecipe.source, input);
  assert.equal(result.status, "parsed");
  const verification = await runStoredRecipeVerification(currentRecipe, input, binding);
  const authority = {
    ...sourceIdentity,
    profile: "candidate",
    allowedFields: partialFields,
    evidenceAuthority: {
      storedVerification: {
        partialAnnouncement: true,
        sha256: sha256Text(currentRecipe.verification),
        documentRoles: {
          lineup: "announcement",
          status: "announcement",
          ticketsUrl: "entry",
          ticketStatus: "entry",
        },
      },
    },
  };
  const draft = {
    binding,
    recipe: currentRecipe,
    revision: 1,
    editionId: "example",
    programSha256: sha256Text(currentRecipe.source),
  };
  const control = prepareProgramCaptureSet(
    binding,
    currentRecipe,
    captures,
    expiresAt,
    acquisition,
    undefined,
    chainProof,
  );
  const selection = {
    version: 1,
    profile: authority.profile,
    allowedFields: authority.allowedFields,
    evidenceAuthority: authority.evidenceAuthority,
    registrationAuditId: "registered",
    authorityAuditId: "approved",
    programSha256: draft.programSha256,
    manifestSha256: control.sha256,
    baselineSha256: migrationDigest(baseline),
    outputSha256: migrationDigest(result.value),
    expiresAt,
    acquisition,
  };
  return {
    binding,
    captures,
    acquisition,
    result,
    verification,
    authority,
    draft,
    chainProof,
    control,
    selection,
  };
}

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

test("protected chained preflight matches each claim to its own role and keeps activation dormant", async () => {
  const f = await scopedFixture();
  const approval = programSelectionEvidence.parse(f.selection);
  const preflight = await prepareProgramSelection(
    f.draft,
    approval,
    sourceIdentity,
    f.captures,
    baseline,
    checkedAt,
  );
  assert.equal(preflight.status, "verified");
  assert.deepEqual(preflight.documents, f.control.manifest.documents);
  assert.deepEqual(
    programCaptureInput(f.binding, f.captures, preflight.chainProof).documents.map((d) => d.url),
    urls,
  );
  const projection = programReviewPreview(
    f.draft,
    f.captures,
    f.result,
    f.authority,
    baseline,
    f.verification,
    preflight.chainProof,
  );
  assert.equal(projection.status, "projected");
  assert.equal(projection.diagnostic, false);
  assert.deepEqual(
    projection.preview.documents.map(({ url }) => url),
    urls,
  );
  assert.equal(
    f.result.value.candidate.evidence.find(({ field }) => field === "status").sourceUrl,
    urls[0],
  );
  for (const [field, capture] of [
    ["lineup", f.captures[2]],
    ["status", f.captures[2]],
    ["ticketsUrl", f.captures[0]],
    ["ticketStatus", f.captures[0]],
  ]) {
    const proof = projection.programCandidate.evidence.find((item) => item.field === field);
    assert.equal(proof.sourceUrl, capture.url);
    assert.equal(proof.observedAt, capture.observedAt);
    assert.equal(proof.contentHash, sha256Text(capture.body));
  }
  const state = {
    user: { findUnique: async () => ({ role: "ADMIN" }) },
    importerRecipeActivation: { findUnique: async () => null },
    importerRecipeDraft: { findUnique: async () => f.draft },
    festivalSource: {
      findUnique: async () => ({
        editionId: "example",
        edition: { recordState: "CURRENT", year: 2027, festivalId: "festival" },
        festivalId: "festival",
        editionYear: 2027,
        url: urls[0],
        fetchUrl: null,
        requestHeaders: null,
        followLinkPattern: null,
      }),
    },
    $executeRaw: async () => 0,
  };
  const preview = await previewRecipeDraft(state, { sourceId: "source", revision: 1 }, f.captures);
  assert.deepEqual(preview, {
    ...f.result,
    programSha256: f.draft.programSha256,
    verification: f.verification,
  });
  const readOnly = { $transaction: (fn) => fn(state) };
  await assert.rejects(
    changeRecipeActivation(readOnly, {
      sourceId: "source",
      actorId: "admin",
      expectedGeneration: 0,
      reason: "Reviewed capture",
      target: { revision: 1, captures: f.captures, programEvidence: approval },
    }),
    /requires reviewed publication support/,
  );
});

test("retained worker and control captures reconstruct chain proof in recorded order", async () => {
  const f = await scopedFixture();
  let inserted;
  const db = {
    $queryRaw: async () => [{ charged: 0n }],
    importerRecipeCaptureRun: {
      async create({ data }) {
        inserted = data;
        return data;
      },
    },
  };
  const scope = { sourceId: "source", draft: f.draft, actorId: "admin" };
  await assert.rejects(
    storeApprovedProgramControl(db, scope, f.captures, f.acquisition, checkedAt),
    /exact chained HTML discovery proof/,
  );
  await storeApprovedProgramControl(db, scope, f.captures, f.acquisition, checkedAt, f.chainProof);
  const pinned = {
    id: "pin",
    sourceId: "source",
    revision: 1,
    generation: 1,
    claimedAt: new Date(releaseDate),
    catalogueContext: null,
  };
  const rowsFrom = (bodies) => ({
    user: { findUnique: async () => ({ role: "ADMIN" }) },
    importerRecipeCaptureRun: {
      findUnique: async ({ where }) => {
        assert.equal(where.id, "capture");
        if (where.recordedBy) assert.equal(where.recordedBy, RECIPE_WORKER_LABEL);
        return row;
      },
    },
    importerRecipeCaptureBody: { findMany: async () => [...bodies].reverse() },
  });
  let row = { ...inserted, draft: f.draft, pin: null };
  const now = new Date(Date.parse(checkedAt) + 1_000).toISOString();
  const restored = await readApprovedProgramControl(
    rowsFrom(inserted.bodies.create),
    {
      id: "capture",
      sourceId: "source",
      draft: f.draft,
      manifestSha256: row.manifestSha256,
      expiresAt: row.expiresAt.toISOString(),
    },
    now,
  );
  assert.deepEqual(
    programCaptureInput(f.binding, restored.captures, restored.chainProof).documents.map(
      (d) => d.url,
    ),
    urls,
  );
  const payload = serializeCapturedProgramResult(f);
  const sealed = prepareProgramCaptureSet(
    f.binding,
    f.draft.recipe,
    f.captures,
    expiresAt,
    f.acquisition,
    { payload, outcome: { status: "candidate", diagnostic: false } },
    f.chainProof,
  );
  row = {
    manifest: sealed.manifest,
    manifestSha256: sealed.sha256,
    pin: pinned,
    draft: f.draft,
    recordedAt: new Date(checkedAt),
    expiresAt: new Date(expiresAt),
  };
  const storedBodies = [...f.captures.map(({ body }) => body), payload].map((body, position) => ({
    position,
    body: Buffer.from(body),
  }));
  const key = { id: "capture", actorId: "admin" };
  const worker = await readProgramCaptureEvidence(rowsFrom(storedBodies), key, now);
  assert.equal(worker.status, "verified");
  assert.deepEqual(worker.programResult, f.result);
  assert.deepEqual(worker.verificationResult, f.verification);
  assert.deepEqual(
    programCaptureInput(f.binding, worker.captures, worker.chainProof).documents.map((d) => d.url),
    urls,
  );
  assert.deepEqual(await readProgramCaptureEvidence(rowsFrom(storedBodies.slice(1)), key, now), {
    status: "unavailable",
    reason: "missingDocument",
  });
  const altered = structuredClone(storedBodies);
  altered[1].body = Buffer.from(news.replace("2027", "2026"));
  assert.deepEqual(await readProgramCaptureEvidence(rowsFrom(altered), key, now), {
    status: "invalid",
  });
});

test("a withheld or role-mismatched verifier cannot authorize a chained selection", async () => {
  const held = await scopedFixture(verifiedRecipe, [
    admissionWitness,
    news,
    announcementWitness.replace("2027 announced artists", "2026 announced artists"),
  ]);
  assert.deepEqual(held.verification, { status: "parsed", value: { status: "withheld" } });
  const projection = programReviewPreview(
    held.draft,
    held.captures,
    held.result,
    held.authority,
    baseline,
    held.verification,
    held.chainProof,
  );
  assert.equal(projection.diagnostic, true);
  assert.deepEqual(projection.programCandidate.evidence, []);
  assert.equal(projection.programCandidate.lineup, undefined);
  const rejected = await prepareProgramSelection(
    held.draft,
    held.selection,
    sourceIdentity,
    held.captures,
    baseline,
    checkedAt,
  );
  assert.equal(rejected.status, "blocked");
  assert.equal(rejected.reason, "Candidate cannot authorize selection");
  const good = await scopedFixture();
  const verification = structuredClone(good.verification);
  verification.value.claims.find(({ field }) => field === "status").role = "entry";
  assert.equal(
    programReviewPreview(
      good.draft,
      good.captures,
      good.result,
      good.authority,
      baseline,
      verification,
      good.chainProof,
    ).status,
    "blocked",
  );
  const unsafeScope = structuredClone(good.authority);
  unsafeScope.evidenceAuthority.storedVerification.documentRoles.status = "entry";
  assert.equal(
    programReviewPreview(
      good.draft,
      good.captures,
      good.result,
      unsafeScope,
      baseline,
      good.verification,
      good.chainProof,
    ).status,
    "blocked",
  );
});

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
