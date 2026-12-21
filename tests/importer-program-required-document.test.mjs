import { DECLARED_PROGRAM_BYTES, PROGRAM_PAGE_BYTES } from "../lib/ingestion/program-budgets.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { RECIPE_PROGRAM_ENGINE, runnerForBinding } from "../lib/ingestion/recipe-program/runner.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import {
  prepareProgramSelection,
  programSelectionTarget,
} from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://festival.example.test";
const entryUrl = origin + "/";
const ticketUrl = origin + "/public/entry-pass";
const entryBody =
  '<main><a href="/tickets">View tickets</a><a href="https://elsewhere.test/">Other</a></main>';
const html = { "content-type": "text/html;charset=utf-8" };
const role = { kind: "requiredDocument", role: "admission", targetPath: "/public/entry-pass" };
const draftBinding = {
  version: 1,
  bindingId: "required-admission",
  revision: 1,
  origin,
  entryPath: "/",
  editionYear: 2027,
  documentPaths: ["/", role.targetPath],
};
const bound = (child = role) => ({ ...draftBinding, linkedHtml: { children: [child] } });
const binding = recipeBinding.parse(bound({ ...role, maxBytes: DECLARED_PROGRAM_BYTES }));
const legacy = recipeBinding.parse(bound({ ...role, maxBytes: 1_048_576 }));
const recipe = {
  version: 2,
  recipeId: binding.bindingId,
  revision: 1,
  engine: RECIPE_PROGRAM_ENGINE,
  source:
    "function parse({documents}) { return {candidate: {role: documents[1].stepId, bytes: documents[1].body.length}}; }",
};
const time = Date.parse("2026-12-10T01:00:00.000Z");
const checkedAt = new Date(time + 60_000).toISOString();
const expiresAt = new Date(time + 86_400_000).toISOString();

function pageOfSize(size) {
  return "<!--" + "x".repeat(size - 7) + "-->";
}

function fixture({ entry = entryBody, admission = pageOfSize(PROGRAM_PAGE_BYTES + 1) } = {}) {
  const calls = [];
  let elapsed = 0;
  const now = () => time + elapsed++;
  const budget = createLocalRecipeOriginBudget(now);
  const acquire = createProgramAcquirer(
    async (url, options) => {
      calls.push({ url, ...options });
      if (url === entryUrl) return new Response(entry, { headers: html });
      assert.equal(url, ticketUrl);
      return admission instanceof Response ? admission : new Response(admission, { headers: html });
    },
    budget,
    now,
  );
  return { calls, acquire };
}

test("an explicit required document only authorizes its exact scoped HTML path", async () => {
  for (const child of [
    { ...role, targetPath: "/other" },
    { ...role, targetPath: "/public/entry-pass?alternate=1" },
    { ...role, targetPath: "/public/entry-pass#archive" },
    { ...role, targetPath: "//elsewhere.test/pass" },
    { ...role, targetPath: "/" },
    { ...role, role: "entry" },
    { ...role, maxBytes: 2 * DECLARED_PROGRAM_BYTES },
    { ...role, optional: true },
  ])
    assert.equal(recipeBinding.safeParse(bound(child)).success, false);
  assert.equal(
    recipeBinding.safeParse({ ...binding, documentPaths: ["/", role.targetPath, "/third"] })
      .success,
    false,
  );
  assert.equal(
    recipeBinding.safeParse({ ...binding, entryFetchPath: "/alternate" }).success,
    false,
  );
  assert.equal(
    recipeBinding.safeParse({ ...binding, entryMaxBytes: DECLARED_PROGRAM_BYTES }).success,
    false,
  );

  let dnsCalls = 0;
  const request = createNativeRecipeRequest(binding, async () => {
    dnsCalls++;
    return [];
  });
  const signal = AbortSignal.timeout(1000);
  const unrelatedParent = {
    url: "https://elsewhere.test/",
    body: entryBody,
    format: "html",
    observedAt: checkedAt,
  };
  for (const [url, linkedHtmlParent] of [
    [ticketUrl, undefined],
    [ticketUrl, unrelatedParent],
    [entryUrl + "tickets", { ...unrelatedParent, url: entryUrl }],
    [ticketUrl + "?alternate=1", { ...unrelatedParent, url: entryUrl }],
  ])
    await assert.rejects(
      request(url, { signal, linkedHtmlParent }),
      /outside its registered binding/,
    );
  assert.equal(dnsCalls, 0);
});

test("one deadline acquires the entry and the required child without a discovery link", async () => {
  const body = pageOfSize(DECLARED_PROGRAM_BYTES);
  const f = fixture({ admission: body });
  await assert.rejects(f.acquire(binding, ticketUrl), /requires its approved parent/);
  assert.equal(f.calls.length, 0);
  const result = await f.acquire(binding);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(
    f.calls.map(({ url }) => url),
    [entryUrl, ticketUrl],
  );
  assert.equal(f.calls[0].signal, f.calls[1].signal);
  assert.ok(f.calls.every(({ redirect }) => redirect === "manual"));
  assert.deepEqual(f.calls[1].linkedHtmlParent, result.captures[0]);
  assert.equal(result.captures[1].body, body);
  assert.equal(result.acquisition[1].contentType, "text/html");
  const input = programCaptureInput(binding, result.captures.toReversed());
  assert.deepEqual(
    input.documents.map(({ stepId }) => stepId),
    ["entry", role.role],
  );
  const guest = await runnerForBinding(binding)(recipe.source, input);
  assert.deepEqual(guest, {
    status: "parsed",
    value: { candidate: { role: role.role, bytes: DECLARED_PROGRAM_BYTES } },
  });
  const child = input.documents[1];
  // The verifier can receive only the child, still pinned to the same role and URL.
  const runChild = (change) =>
    runnerForBinding(binding)(
      "function parse({documents}) { return {role: documents[0].stepId}; }",
      { ...input, documents: [{ ...child, ...change }] },
    );
  assert.deepEqual(await runChild({}), { status: "parsed", value: { role: role.role } });
  for (const change of [{ stepId: "entry" }, { url: entryUrl }, { format: "json" }])
    assert.deepEqual(await runChild(change), { status: "failed", reason: "invalidInput" });
  const payload = JSON.stringify(guest);
  const sealed = prepareProgramCaptureSet(
    binding,
    recipe,
    result.captures,
    expiresAt,
    result.acquisition,
    {
      payload,
      outcome: { status: "candidate", diagnostic: false },
    },
  );
  assert.deepEqual(sealed.manifest.linkedHtml, [
    { role: role.role, outcome: "approved", url: ticketUrl },
  ]);
  assert.deepEqual(
    sealed.manifest.documents.map(({ maxBytes, sha256 }) => ({ maxBytes, sha256 })),
    [
      { maxBytes: undefined, sha256: sha256Text(entryBody) },
      { maxBytes: DECLARED_PROGRAM_BYTES, sha256: sha256Text(body) },
    ],
  );
  assert.equal(
    verifySealedProgramCaptures(
      binding,
      recipe,
      sealed.sha256,
      sealed.manifest,
      result.captures.toReversed(),
      checkedAt,
      payload,
    ).status,
    "verified",
  );

  const mutations = [
    (manifest) => {
      manifest.linkedHtml[0].role = "archive";
    },
    (manifest) => {
      manifest.linkedHtml[0].url += "?alternate=1";
    },
    (manifest) => {
      manifest.linkedHtml = [{ role: role.role, outcome: "absent" }];
    },
    (manifest) => {
      manifest.linkedHtml.push({ role: "archive", outcome: "absent" });
    },
    (manifest) => {
      manifest.documents = manifest.documents.toReversed();
    },
    (manifest) => {
      delete manifest.documents[1].maxBytes;
    },
    (manifest) => {
      manifest.documents[1].acquisition.contentType = null;
    },
    (manifest) => {
      manifest.documents[1].acquisition.finalUrl = ticketUrl + "/";
    },
    (manifest) => {
      manifest.documents[1].acquisition.requestedUrl = ticketUrl + "/";
    },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(sealed.manifest);
    mutate(changed);
    const replay = verifySealedProgramCaptures(
      binding,
      recipe,
      sha256Text(JSON.stringify(changed)),
      changed,
      result.captures,
      checkedAt,
      payload,
    );
    assert.deepEqual(replay, { status: "invalid" }, mutate.toString());
  }
  for (const captures of [
    result.captures.slice(0, 1),
    [result.captures[0], { ...result.captures[1], url: ticketUrl + "/" }],
    [result.captures[0], { ...result.captures[1], observedAt: "2026-12-09T00:00:00.000Z" }],
    [result.captures[0], { ...result.captures[1], format: "json" }],
    [...result.captures, result.captures[1]],
  ])
    assert.throws(() => programCaptureInput(binding, captures));
});

test("legacy required HTML keeps its declaration and its proof across the old byte boundary", async () => {
  const run = runnerForBinding(legacy);
  // Digests from the original 1 MiB fixture on #1078.
  const pair = "a3765aedcc8f340a78027794c7ef2343075fe8001990a3293b859e4a77b3926b";
  for (const size of [1_048_576, 1_048_577, 2_097_152]) {
    const { captures, acquisition, failures } = await fixture({
      admission: pageOfSize(size),
    }).acquire(legacy);
    assert.deepEqual(failures, []);
    const sealed = prepareProgramCaptureSet(legacy, recipe, captures, expiresAt, acquisition);
    const { manifest } = sealed;
    if (size === 1_048_576)
      assert.equal(
        sealed.sha256,
        "a6222297dbf804830426de6a5a7809265363898ff8675d8cdeb5be322ed9e1a1",
      );
    assert.equal(manifest.pairSha256, pair);
    const [parent, child] = manifest.documents;
    assert.equal(parent.maxBytes, undefined);
    assert.equal(child.maxBytes, 1_048_576);
    assert.equal(child.bytes, size);
    const replay = (value) =>
      verifySealedProgramCaptures(
        legacy,
        recipe,
        sha256Text(JSON.stringify(value)),
        value,
        captures,
        checkedAt,
      );
    assert.equal(replay(manifest).status, "verified");
    assert.equal(
      replay({ ...manifest, documents: [parent, { ...child, maxBytes: 2_097_152 }] }).status,
      "invalid",
    );
    if (size === 2_097_152) {
      const input = programCaptureInput(legacy, captures);
      assert.deepEqual(await run(recipe.source, input), {
        status: "parsed",
        value: { candidate: { role: role.role, bytes: size } },
      });
      const childOnly = { ...input, documents: [input.documents[1]] };
      assert.equal((await run("function parse() { return {}; }", childOnly)).status, "parsed");
      for (const change of [{ stepId: "entry" }, { url: entryUrl }, { format: "text" }])
        assert.equal(
          (
            await run(recipe.source, {
              ...input,
              documents: [{ ...input.documents[1], ...change }],
            })
          ).reason,
          "invalidInput",
        );
    }
  }
});

test("complete admission selection rejects split roles even on small captured pages", async () => {
  const { captures, acquisition } = await fixture({ admission: "<main>Tickets</main>" }).acquire(
    legacy,
  );
  const digest = "a".repeat(64);
  const target = (ticketStatus) => ({
    revision: 1,
    captures,
    programEvidence: {
      version: 1,
      profile: "candidate",
      registrationAuditId: "registered",
      authorityAuditId: "approved",
      allowedFields: ["startDate", "endDate", "ticketsUrl", "ticketStatus"],
      evidenceAuthority: {
        storedVerification: {
          sha256: digest,
          completeCandidate: { requiredFields: ["startDate", "endDate"] },
          documentRoles: {
            startDate: "entry",
            endDate: "entry",
            ticketsUrl: role.role,
            ticketStatus,
          },
        },
      },
      acquisition,
      expiresAt,
      programSha256: digest,
      manifestSha256: digest,
      baselineSha256: digest,
      outputSha256: digest,
    },
  });
  const approved = target(role.role);
  assert(programSelectionTarget.safeParse(approved).success);
  const larger = { ...captures[1], body: pageOfSize(2_097_152) };
  assert(
    programSelectionTarget.safeParse({ ...approved, captures: [captures[0], larger] }).success,
  );
  assert(
    !programSelectionTarget.safeParse({
      ...approved,
      captures: [{ ...captures[0], body: larger.body }, captures[1]],
    }).success,
  );
  const db = { $transaction: () => assert.fail("Invalid roles reached selection") };
  for (const wrong of ["entry", "other"]) {
    await assert.rejects(
      changeRecipeActivation(db, {
        sourceId: "source",
        actorId: "admin",
        expectedGeneration: 0,
        reason: "Verify exact role assignment",
        target: target(wrong),
      }),
      /Invalid captured document/u,
    );
  }
});

test("missing, oversized, foreign or retried required children discard the whole observation", async () => {
  const moved = new Response(null, {
    status: 302,
    headers: { location: "https://elsewhere.test/" },
  });
  const mismatch = new Response("<body>Redirected body</body>", { headers: html });
  Object.defineProperty(mismatch, "url", { value: ticketUrl + "/" });
  for (const [response, expected, target] of [
    [pageOfSize(PROGRAM_PAGE_BYTES + 1), { reason: "bodyTooLarge" }, bound()],
    [pageOfSize(DECLARED_PROGRAM_BYTES + 1), { reason: "bodyTooLarge" }, legacy],
    [pageOfSize(DECLARED_PROGRAM_BYTES + 1), { reason: "bodyTooLarge" }, binding],
    [moved, { reason: "http", status: 302 }, binding],
    [mismatch, { reason: "destinationChanged" }, binding],
    [new Response("", { headers: html }), { reason: "emptyBody" }, binding],
    [new Response("plain"), { reason: "unexpectedContentType" }, binding],
    [new Response(new Uint8Array([0x3c, 0x3e])), { reason: "unexpectedContentType" }, binding],
    [
      new Response("rate limit", { status: 429, headers: { "retry-after": "60" } }),
      { reason: "http", status: 429 },
      binding,
    ],
  ]) {
    const f = fixture({ admission: response });
    assert.deepEqual(await f.acquire(target), {
      captures: [],
      acquisition: [],
      failures: [{ ...expected, stepId: role.role }],
    });
    assert.equal(f.calls.length, 2);
    if (expected.status === 429) {
      const retried = await f.acquire(target);
      assert.equal(retried.failures[0].reason, "originPaused");
      assert.equal(retried.failures[0].stepId, "entry");
      assert.equal(f.calls.length, 2);
    }
  }
  const f = fixture({ entry: pageOfSize(PROGRAM_PAGE_BYTES + 1) });
  assert.deepEqual(await f.acquire(binding), {
    captures: [],
    acquisition: [],
    failures: [{ reason: "bodyTooLarge", stepId: "entry" }],
  });
  assert.equal(f.calls.length, 1);
});

test("required HTML remains unavailable for native selection", async () => {
  const result = await prepareProgramSelection({ binding }, null, {}, [], null, checkedAt);
  assert.deepEqual(result, {
    status: "blocked",
    reason: "Executable recipe with a required HTML child requires reviewed activation support",
  });
});
