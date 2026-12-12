import assert from "node:assert/strict";
import test from "node:test";
import { RECIPE_PROGRAM_ENGINE } from "../lib/ingestion/recipe-program/protocol.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import {
  matchesProgramSourceTransport,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";

const origin = "https://festival.example.test";
const root = origin + "/";
const binding = {
  version: 1,
  revision: 1,
  bindingId: "official",
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
};
const recipe = {
  version: 2,
  revision: 1,
  recipeId: "official",
  engine: RECIPE_PROGRAM_ENGINE,
  source: "function parse(){return {}}",
  verification: "function parse(){return {status:'withheld'}}",
};
const direct = {
  editionId: "current",
  fetchUrl: null,
  requestHeaders: null,
  followLinkPattern: null,
};
const fetch = { ...binding, registeredFetchUrl: true, entryFetchPath: "/artists/" };
const follow = (followLinkPattern = "^/updates/2027-release\\d+/?$") => ({
  ...binding,
  linkedHtml: { children: [{ kind: "followLink", role: "article", followLinkPattern }] },
});
const first = "/updates/2027-release12/";
const second = "/updates/2027-release9";
const html = '<a href="' + first + '">New</a><a href="' + second + '">Prior</a>';
const checkedAt = "2026-12-10T09:00:00.000Z";
const expiresAt = "2026-12-11T09:00:00.000Z";

test("registered physical entry and follow rule require the entire reviewed source transport", () => {
  for (const [input, source, changed] of [
    [
      fetch,
      { ...direct, fetchUrl: origin + fetch.entryFetchPath },
      { fetchUrl: origin + "/changed/" },
    ],
    [
      follow(),
      { ...direct, followLinkPattern: follow().linkedHtml.children[0].followLinkPattern },
      { followLinkPattern: "^/updates/2027-release12/?$" },
    ],
  ]) {
    const pair = validateStoredRecipeDraft(input, recipe);
    const digest = (row) => recipeSourceAuthorityKey(row, 1, pair).sourceSha256;
    assert(matchesProgramSourceTransport(source, pair.binding));
    assert.notEqual(digest(source), digest({ ...source, ...changed }));
    assert.throws(() => validateStoredRecipeDraft(input, { ...recipe, verification: undefined }));
    for (const invalid of [
      direct,
      { ...source, ...changed },
      { ...source, requestHeaders: {} },
      { ...source, fetchUrl: root, followLinkPattern: "^/news/2027/?$" },
    ])
      assert.equal(matchesProgramSourceTransport(invalid, pair.binding), false);
  }
  const { registeredFetchUrl: _, ...legacy } = fetch;
  assert(matchesProgramSourceTransport(direct, legacy));
  assert(
    !matchesProgramSourceTransport({ ...direct, fetchUrl: origin + legacy.entryFetchPath }, legacy),
  );
  for (const input of [
    { ...binding, registeredFetchUrl: true },
    { ...fetch, entryFetchPath: "//other.example/" },
    { ...fetch, entryMaxBytes: 1048576 },
    { ...follow(), entryFetchPath: "/other/" },
    { ...follow(), entryMaxBytes: 1048576 },
    { ...follow(), documentPaths: ["/", first] },
    follow("^/updates/2026-release\\d+/?$"),
    follow("^/updates/.+/?$"),
    follow("^/updates/2027-release\\d+.*$"),
    follow("^/updates/2027-release(1|2)$"),
    follow("^//2027/$"),
  ])
    assert.equal(recipeBinding.safeParse(input).success, false);
});

async function collect(input, body) {
  const requests = [];
  const now = () => Date.parse(checkedAt);
  const acquire = createProgramAcquirer(
    async (url, options) => {
      requests.push(url);
      assert.equal(options.redirect, "manual");
      if (url !== root) assert.equal(options.linkedHtmlParent.body, body);
      return new Response(url === root ? body : "<main>Bill</main>", {
        headers: { "content-type": "text/html" },
      });
    },
    createLocalRecipeOriginBudget(now),
    now,
  );
  const result = await acquire(input);
  return { ...result, requests };
}

test("the first approved active HTML link is required before GET and re-derived from the sealed parent", async () => {
  for (const [input, body, path] of [
    [follow(), html, first],
    [follow(), '<a href="' + origin + second + '">Current</a>', second],
    [
      follow("^/events/live-2027/bill/?$"),
      '<a href="/events/live-2027/bill/">Bill</a>',
      "/events/live-2027/bill/",
    ],
  ]) {
    const { requests, captures, acquisition, failures } = await collect(input, body);
    assert.deepEqual(failures, []);
    assert.deepEqual(requests, [root, origin + path]);
    assert.deepEqual(
      programCaptureInput(input, captures).documents.map((doc) => doc.stepId),
      ["entry", "article"],
    );
    const { manifest } = prepareProgramCaptureSet(input, recipe, captures, expiresAt, acquisition);
    const verify = (bound, saved, docs) =>
      verifySealedProgramCaptures(
        bound,
        recipe,
        sha256Text(JSON.stringify(saved)),
        saved,
        docs,
        checkedAt,
      ).status;
    assert.equal(verify(input, manifest, captures), "verified");
    assert.equal(verify(follow("^/events/2027/other/?$"), manifest, captures), "invalid");
    const altered = structuredClone(manifest);
    const changed = [{ ...captures[0], body: "<main>No link</main>" }, captures[1]];
    altered.documents[0].sha256 = sha256Text(changed[0].body);
    altered.documents[0].bytes = Buffer.byteLength(changed[0].body);
    assert.equal(verify(input, altered, changed), "invalid");
  }
  const request = createNativeRecipeRequest(follow(), async () =>
    assert.fail("Unexpected DNS lookup"),
  );
  const parent = { url: root, format: "html", body: html, observedAt: checkedAt };
  await assert.rejects(
    request(origin + second, { linkedHtmlParent: parent }),
    /outside its registered binding/,
  );
  for (const body of [
    '<a href="' + first + '" hidden>Bill</a>',
    '<base href="/other/">' + html,
    '<a href="' + first + '?other">Other</a>',
    '<a href="https://elsewhere.test' + first + '">Other</a>',
    '<script src="' + first + '"></script>',
    '<a href="/updates/2026-release1">Old</a>',
  ]) {
    const result = await collect(follow(), body);
    assert.deepEqual(result.requests, [root]);
    assert.deepEqual(result.captures, []);
    assert.equal(result.failures[0].reason, "linkEvidence");
    await assert.rejects(
      request(origin + first, { linkedHtmlParent: { ...parent, body } }),
      /outside its registered binding/,
    );
  }
});
