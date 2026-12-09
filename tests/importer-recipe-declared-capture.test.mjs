import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecipeAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { captureInput, sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { recipeCollectionOutcome, replayRecipe } from "../lib/ingestion/recipes/replay.ts";
import {
  readSealedRecipeManifest,
  replaySealedRecipe,
  sealRecipeCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://festival.example.test";
const entryUrl = origin + "/";
const childUrl = origin + "/details";
const binding = {
  version: 1,
  bindingId: "capture-fixture",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/", "/details"],
};
const reader = (selector) => ({ kind: "html", selector });
const legacyRecipe = {
  version: 1,
  recipeId: "capture-fixture",
  revision: 1,
  steps: [
    {
      id: "entry",
      access: { kind: "entry" },
      format: "html",
      edition: reader("title"),
      fields: {},
    },
    {
      id: "child",
      access: { kind: "link", from: "entry", targetPath: "/details", selector: "#details" },
      format: "html",
      edition: reader("title"),
      fields: { lineup: reader(".artist") },
    },
  ],
};
const defaultLimit = 512 * 1024;
const declaredLimit = 1024 * 1024;
const declaredRecipe = (access = {}) => ({
  ...legacyRecipe,
  steps: [
    legacyRecipe.steps[0],
    {
      ...legacyRecipe.steps[1],
      access: { kind: "declared", from: "entry", targetPath: "/details", ...access },
    },
  ],
});
const at = "2026-12-09T09:00:00.000Z";
const now = "2026-12-09T09:00:01.000Z";
const expiry = "2026-12-10T09:00:00.000Z";
const entryHtml = '<title>2027</title><a id="details" href="/details">Details</a>';
const noApprovedAnchor =
  '<title>2027</title><base href="https://other.example.test/"><a href="/elsewhere">Details</a>';
const childHtml = '<title>2027</title><p class="artist">Fixture Act</p>';
const capture = (url, body, observedAt = at) => ({ url, format: "html", observedAt, body });
const receipt = ({ url }) => ({
  requestedUrl: url,
  finalUrl: url,
  redirects: [],
  status: 200,
  contentType: "text/html",
});
const acquireAt = (request) => createRecipeAcquirer(request, () => Date.parse(at));

function paddedChild(bytes) {
  return childHtml + "<!--" + "x".repeat(bytes - Buffer.byteLength(childHtml) - 7) + "-->";
}

function response(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { "content-type": "text/html", ...headers } });
}

function seal(recipe, result) {
  return sealRecipeCaptures(
    binding,
    recipe,
    result.captures,
    expiry,
    result.acquisition,
    result.failures,
  );
}

test("existing link recipes keep exact V1 and V2 capture and pair digests", () => {
  const inputs = [capture(entryUrl, entryHtml), capture(childUrl, childHtml)];
  const manifests = [
    [undefined, "3496415b072a43377d35ef0fd4fbdbfe8255897fb6f0510dc4865012a057ca10"],
    [inputs.map(receipt), "d61617dbbf9571d318df9306654055206d8dfca958de195cd089f12e6f2c9458"],
  ];
  for (const [acquisition, expected] of manifests) {
    const sealed = sealRecipeCaptures(binding, legacyRecipe, inputs, expiry, acquisition);
    assert.equal(sealed.sha256, expected);
    assert.equal(
      sealed.manifest.pairSha256,
      "8cc3931cd67ca191f3b288dd171636174be9dab180864555250945c37b40039c",
    );
    assert.equal(
      replaySealedRecipe(binding, legacyRecipe, expected, sealed.manifest, inputs, now).status,
      "replayed",
    );
  }
});

test("a declared child uses only the exact authorized path, after edition-proven entry", async () => {
  const recipe = declaredRecipe();
  const calls = [];
  let home = noApprovedAnchor;
  const acquire = acquireAt(async (url, { redirect }) => {
    assert.equal(redirect, "manual");
    calls.push(url);
    return response(url === entryUrl ? home : childHtml);
  });
  const result = await acquire(binding, recipe);
  assert.deepEqual(calls, [entryUrl, childUrl]);
  assert.equal(result.replay.requiredCollectionComplete, true);
  assert.deepEqual(result.replay.observations.lineup.value, ["Fixture Act"]);
  assert.equal(result.replay.steps[1].discovery, undefined);
  assert.throws(() => validateRecipeDraft(binding, recipe), /offline parity only/);

  calls.length = 0;
  home = noApprovedAnchor.replace("2027", "2026");
  assert.deepEqual(
    (await acquire(binding, recipe)).replay.steps.map(({ outcome }) => outcome),
    ["failed", "notAttempted"],
  );
  assert.deepEqual(calls, [entryUrl]);
  calls.length = 0;
  for (const access of [
    { targetPath: "/" },
    { targetPath: "/outside" },
    { targetPath: "https://other.example.test/details" },
    { targetPath: "//other.example.test/details" },
    { targetPath: "/details?tracking=1" },
    { from: "missing-parent" },
    { maxBytes: declaredLimit + 1 },
  ]) {
    await assert.rejects(() => acquire(binding, declaredRecipe(access)));
  }
  await assert.rejects(() =>
    acquire({ ...binding, documentPaths: ["/", "/details", "/extra"] }, recipe),
  );
  const optional = declaredRecipe();
  optional.steps[1].required = false;
  await assert.rejects(() => acquire(binding, optional));
  assert.deepEqual(calls, []);
});

test("only the opted-in child can reach 1 MiB and its larger limit is sealed", async () => {
  const recipe = declaredRecipe({ maxBytes: declaredLimit });
  let home = noApprovedAnchor;
  let child = paddedChild(declaredLimit);
  const calls = [];
  const acquire = acquireAt(async (url) => {
    calls.push(url);
    return response(url === entryUrl ? home : child);
  });
  const result = await acquire(binding, recipe);
  assert.deepEqual(result.failures, []);
  assert.equal(result.replay.requiredCollectionComplete, true);
  assert.equal(captureInput.safeParse(result.captures[1]).success, false);
  assert.throws(
    () => sealRecipeCaptures(binding, recipe, result.captures, expiry),
    /acquisition receipts/,
  );
  assert.throws(
    () => replayRecipe(binding, declaredRecipe(), result.captures),
    /Invalid captured document/,
  );
  const { manifest, sha256 } = seal(recipe, result);
  assert.deepEqual(
    manifest.documents.map(({ url, bytes, maxBytes }) => ({ url, bytes, maxBytes })),
    [
      { url: entryUrl, bytes: Buffer.byteLength(home), maxBytes: undefined },
      { url: childUrl, bytes: declaredLimit, maxBytes: declaredLimit },
    ],
  );
  assert.equal(
    replaySealedRecipe(binding, recipe, sha256, manifest, result.captures, now).status,
    "replayed",
  );
  assert.deepEqual(
    replaySealedRecipe(binding, declaredRecipe(), sha256, manifest, result.captures, now),
    {
      status: "invalid",
    },
  );

  const tampered = structuredClone(manifest);
  delete tampered.documents[1].maxBytes;
  assert.equal(readSealedRecipeManifest(tampered, sha256Text(JSON.stringify(tampered))), null);
  const small = [result.captures[0], capture(childUrl, childHtml)];
  const moved = sealRecipeCaptures(binding, recipe, small, expiry, result.acquisition).manifest;
  moved.documents[0].maxBytes = declaredLimit;
  delete moved.documents[1].maxBytes;
  const movedDigest = sha256Text(JSON.stringify(moved));
  assert(readSealedRecipeManifest(moved, movedDigest));
  assert.deepEqual(replaySealedRecipe(binding, recipe, movedDigest, moved, small, now), {
    status: "invalid",
  });
  assert.throws(
    () =>
      sealRecipeCaptures(
        binding,
        recipe,
        [small[1]],
        expiry,
        [result.acquisition[1]],
        [{ stepId: "entry", reason: "http", status: 403 }],
      ),
    /Invalid acquisition failures/,
  );
  const wrongContent = result.acquisition.map((row) =>
    row.requestedUrl === childUrl ? { ...row, contentType: "application/json" } : row,
  );
  assert.throws(
    () => sealRecipeCaptures(binding, recipe, result.captures, expiry, wrongContent),
    /transport proof/,
  );
  assert.throws(
    () =>
      sealRecipeCaptures(
        binding,
        recipe,
        [result.captures[0], { ...result.captures[1], observedAt: "2026-12-09T08:59:59.000Z" }],
        expiry,
        result.acquisition,
      ),
    /Invalid acquisition failures/,
  );

  child = paddedChild(defaultLimit + 1);
  assert.deepEqual((await acquire(binding, declaredRecipe())).failures, [
    { stepId: "child", reason: "bodyTooLarge" },
  ]);
  child = paddedChild(declaredLimit + 1);
  assert.deepEqual((await acquire(binding, recipe)).failures, [
    { stepId: "child", reason: "bodyTooLarge" },
  ]);
  calls.length = 0;
  home = paddedChild(defaultLimit + 1);
  assert.deepEqual((await acquire(binding, recipe)).failures, [
    { stepId: "entry", reason: "bodyTooLarge" },
  ]);
  assert.deepEqual(calls, [entryUrl]);
});

test("a required declared child failure is sealed, blocks review, and preserves origin pause", async () => {
  const recipe = declaredRecipe();
  const calls = [];
  let status = 403;
  const acquire = acquireAt(async (url) => {
    calls.push(url);
    if (url === entryUrl) return response(noApprovedAnchor);
    return response(null, status, { location: "https://other.example.test/", "retry-after": "30" });
  });
  for (status of [403, 302, 429]) {
    const result = await acquire(binding, recipe);
    assert.equal(result.replay.requiredCollectionComplete, false);
    assert.equal(recipeCollectionOutcome(result.replay.steps), "fetch_error");
    assert.deepEqual(result.failures, [{ stepId: "child", reason: "http", status }]);
    assert.deepEqual(
      result.captures.map(({ url }) => url),
      [entryUrl],
    );
    assert.throws(
      () => sealRecipeCaptures(binding, recipe, result.captures, expiry, result.acquisition),
      /Invalid acquisition failures/,
    );
    const { manifest, sha256 } = seal(recipe, result);
    const restored = replaySealedRecipe(binding, recipe, sha256, manifest, result.captures, now);
    assert.equal(restored.status, "replayed");
    assert.deepEqual(restored.acquisitionFailures, result.failures);
    assert.equal(restored.preview.requiredCollectionComplete, false);
  }
  const paused = await acquire(binding, recipe);
  assert.deepEqual(paused.failures, [
    { stepId: "entry", reason: "originPaused", retryAt: Date.parse(at) + 30_000 },
  ]);
  assert.deepEqual(calls, [entryUrl, childUrl, entryUrl, childUrl, entryUrl, childUrl]);
});
