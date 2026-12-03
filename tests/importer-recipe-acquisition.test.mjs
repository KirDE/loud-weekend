import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createRecipeAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { diagnoseRecipeReplay } from "../lib/ingestion/recipes/replay.ts";
import {
  readSealedRecipeManifest,
  replaySealedRecipe,
  sealRecipeCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { MAX_DOCUMENT_BYTES } from "../lib/ingestion/recipes/schema.ts";

const origin = "https://festival.example";
const reader = (selector) => ({ kind: "html", selector });
const binding = {
  version: 1,
  bindingId: "example-2027",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/edition",
  documentPaths: ["/edition", "/about"],
};
const recipe = {
  version: 1,
  recipeId: "example",
  revision: 1,
  steps: [
    {
      id: "home",
      access: { kind: "entry" },
      format: "html",
      edition: reader("#year"),
      fields: { lineup: reader(".artist") },
    },
  ],
};
const linkedRecipe = structuredClone(recipe);
linkedRecipe.steps.push({
  id: "about",
  access: { kind: "link", from: "home", selector: "#organizer", targetPath: "/about" },
  format: "json",
  edition: { kind: "json", path: ["year"] },
  fields: { organizerName: { kind: "json", path: ["organizer"] } },
});
const lineup = '<h1 id="year">2027</h1><p class="artist">A &amp; B</p>';
const home = lineup + '<a id="organizer" href="/about">About</a>';

test("acquisition reuses replay discovery, edition proof and observations", async () => {
  const calls = [];
  const acquire = createRecipeAcquirer((url, options) => {
    assert.equal(options.redirect, "manual");
    assert.equal(options.signal.aborted, false);
    calls.push(url);
    return new Response(
      Buffer.from(
        url.endsWith("/edition") ? home : '{"year":2027,"organizer":"Fixture Organizer"}',
      ),
    );
  });
  const result = await acquire(binding, linkedRecipe);
  assert.deepEqual(calls, [origin + "/edition", origin + "/about"]);
  assert.deepEqual(result.failures, []);
  assert.equal(result.replay.requiredCollectionComplete, true);
  assert.deepEqual(result.replay, diagnoseRecipeReplay(binding, linkedRecipe, result.captures));
  assert.deepEqual(result.replay.observations.lineup.value, ["A & B"]);
  assert.equal(result.replay.observations.organizerName.value, "Fixture Organizer");
});

test("sealed worker capture retains bounded response provenance without headers or parser changes", async () => {
  const start = "2026-12-03T00:00:00.000Z";
  const expiry = "2026-12-04T00:00:00.000Z";
  const acquire = createRecipeAcquirer(
    (url) => {
      const html = url.endsWith("/edition");
      return new Response(html ? home : '{"year":2027,"organizer":"Fixture Organizer"}', {
        headers: {
          "Content-Type": html ? "Text/HTML; charset=UTF-8" : "application/json",
          "Set-Cookie": "session=not-for-retention",
        },
      });
    },
    () => Date.parse(start),
  );
  const { captures, acquisition, replay } = await acquire(binding, linkedRecipe);
  const sealed = sealRecipeCaptures(binding, linkedRecipe, captures, expiry, acquisition);
  assert.equal(sealed.manifest.version, 2);
  assert.deepEqual(
    sealed.manifest.documents.map((doc) => doc.acquisition),
    [
      {
        requestedUrl: binding.origin + "/edition",
        finalUrl: binding.origin + "/edition",
        redirects: [],
        status: 200,
        contentType: "text/html",
      },
      {
        requestedUrl: binding.origin + "/about",
        finalUrl: binding.origin + "/about",
        redirects: [],
        status: 200,
        contentType: "application/json",
      },
    ],
  );
  assert.doesNotMatch(JSON.stringify(sealed.manifest), /cookie|retention|charset/i);
  const restore = (manifest) =>
    replaySealedRecipe(binding, linkedRecipe, sealed.sha256, manifest, captures, start);
  assert.deepEqual(restore(sealed.manifest), { status: "replayed", preview: replay });
  const tampered = structuredClone(sealed.manifest);
  tampered.documents[0].acquisition.contentType = "text/plain";
  assert.deepEqual(restore(tampered), { status: "invalid" });
  assert.throws(() =>
    sealRecipeCaptures(binding, linkedRecipe, captures, expiry, acquisition.slice(1)),
  );
  const historic = sealRecipeCaptures(binding, linkedRecipe, captures, expiry);
  assert.equal(historic.manifest.version, 1);
  assert.deepEqual(readSealedRecipeManifest(historic.manifest, historic.sha256), historic.manifest);
});

test("mismatched media types cannot supply edition evidence or enter a sealed capture", async () => {
  const organizer = '{"year":2027,"organizer":"Fixture Organizer"}';
  const optional = structuredClone(linkedRecipe);
  optional.steps[1].required = false;
  const acquire = createRecipeAcquirer((url) =>
    url.endsWith("/edition")
      ? new Response(home, { headers: { "Content-Type": "application/xhtml+xml" } })
      : new Response(organizer, { headers: { "Content-Type": "text/html; charset=UTF-8" } }),
  );
  const { captures, acquisition, failures, replay } = await acquire(binding, optional);
  assert.deepEqual(
    captures.map(({ url }) => url),
    [origin + "/edition"],
  );
  assert.deepEqual(failures, [{ reason: "unexpectedContentType", stepId: "about" }]);
  assert.equal(replay.requiredCollectionComplete, true);
  assert.deepEqual(replay.observations.lineup.value, ["A & B"]);
  assert.equal(replay.observations.organizerName, undefined);
  const expiry = new Date(Date.now() + 60_000).toISOString();
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    optional,
    captures,
    expiry,
    acquisition,
    failures,
  );
  assert.deepEqual(
    replaySealedRecipe(binding, optional, sha256, manifest, captures, new Date().toISOString()),
    { status: "replayed", preview: replay, acquisitionFailures: failures },
  );

  const wrongEntry = createRecipeAcquirer(
    () => new Response(lineup, { headers: { "Content-Type": "application/json" } }),
  );
  const rejected = await wrongEntry(binding, recipe);
  assert.deepEqual(rejected.captures, []);
  assert.deepEqual(rejected.failures, [{ reason: "unexpectedContentType", stepId: "home" }]);
  assert.equal(rejected.replay.requiredCollectionComplete, false);
  assert.deepEqual(rejected.replay.observations, {});
});

test("shared origin limits actual starts and honors Retry-After across revision changes", async () => {
  let now = Date.parse("2026-12-03T00:00:00Z");
  const started = now;
  const calls = [];
  const held = Promise.withResolvers();
  let active = 0;
  let maxActive = 0;
  const acquire = createRecipeAcquirer(
    async (url) => {
      calls.push([url.slice(origin.length), now - started]);
      maxActive = Math.max(maxActive, ++active);
      try {
        if (url.endsWith("/edition")) return await held.promise;
        return new Response(Buffer.from(lineup));
      } finally {
        active--;
      }
    },
    () => now,
  );
  const a = acquire(binding, recipe);
  const b = { ...binding, bindingId: "another-2027", entryPath: "/about" };
  assert.deepEqual((await acquire(b, recipe)).failures, [{ reason: "originBusy", stepId: "home" }]);
  now += 1_000;
  held.resolve(new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
  assert.deepEqual((await a).failures, [{ reason: "http", status: 429, stepId: "home" }]);
  now += 1_000;
  const newRevision = { ...b, revision: 2 };
  const expectedPause = [{ reason: "originPaused", retryAt: started + 31_000, stepId: "home" }];
  assert.deepEqual((await acquire(newRevision, recipe)).failures, expectedPause);
  now = started + 30_000;
  assert.deepEqual((await acquire(newRevision, recipe)).failures, expectedPause);
  assert.deepEqual(calls, [["/edition", 0]]);
  now = started + 31_000;
  assert.equal((await acquire(newRevision, recipe)).replay.requiredCollectionComplete, true);
  assert.deepEqual(calls, [
    ["/edition", 0],
    ["/about", 31_000],
  ]);
  assert.equal(maxActive, 1);
});

test("invalid binding, rejected discovery and redirect never start a second request", async () => {
  const calls = [];
  let response = new Response(
    Buffer.from(lineup + '<a id="organizer" href="/unapproved">About</a>'),
  );
  const acquire = createRecipeAcquirer((url) => {
    calls.push(url);
    return response;
  });
  await assert.rejects(acquire({ ...binding, documentPaths: ["/edition"] }, linkedRecipe));
  assert.deepEqual(calls, []);
  let result = await acquire(binding, linkedRecipe);
  assert.equal(result.replay.steps[1].reason, "linkEvidence");
  assert.equal(result.replay.requiredCollectionComplete, false);
  assert.deepEqual(calls, [origin + "/edition"]);
  response = Response.redirect(origin + "/about");
  result = await acquire(binding, linkedRecipe);
  assert.deepEqual(result.failures, [{ reason: "http", status: 302, stepId: "home" }]);
  assert.deepEqual(calls, [origin + "/edition", origin + "/edition"]);
  assert.deepEqual(result.captures, []);
});

test("oversized or invalid byte input cannot become captured evidence", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_DOCUMENT_BYTES));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  let response = new Response(body);
  const acquire = createRecipeAcquirer(() => response);
  let result = await acquire(binding, recipe);
  assert.deepEqual(result.failures, [{ reason: "bodyTooLarge", stepId: "home" }]);
  assert.deepEqual(result.captures, []);
  assert.equal(cancelled, true);
  response = new Response(new Uint8Array([0xc3]));
  result = await acquire(binding, recipe);
  assert.deepEqual(result.failures, [{ reason: "invalidEncoding", stepId: "home" }]);
  assert.deepEqual(result.captures, []);
});

test("optional transport failure retains independent evidence and cannot become an observation", async () => {
  const optional = structuredClone(linkedRecipe);
  optional.steps[1].required = false;
  const acquire = createRecipeAcquirer(
    (url) =>
      new Response(url.endsWith("/edition") ? Buffer.from(home) : null, {
        status: url.endsWith("/edition") ? 200 : 503,
      }),
  );
  const result = await acquire(binding, optional);
  assert.deepEqual(result.failures, [{ reason: "http", status: 503, stepId: "about" }]);
  assert.equal(result.replay.requiredCollectionComplete, true);
  assert.deepEqual(result.replay.observations.lineup.value, ["A & B"]);
  assert.equal(result.replay.observations.organizerName, undefined);
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const { captures, acquisition, failures } = result;
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    optional,
    captures,
    expiresAt,
    acquisition,
    failures,
  );
  const restore = (input) =>
    replaySealedRecipe(binding, optional, sha256, input, captures, new Date().toISOString());
  assert.deepEqual(restore(manifest), {
    status: "replayed",
    preview: result.replay,
    acquisitionFailures: failures,
  });
  const tampered = structuredClone(manifest);
  tampered.acquisitionFailures[0].status = 404;
  assert.deepEqual(restore(tampered), { status: "invalid" });
  for (const stepId of ["home", "unknown"]) {
    assert.throws(() =>
      sealRecipeCaptures(binding, optional, captures, expiresAt, acquisition, [
        { ...failures[0], stepId },
      ]),
    );
  }
});

test("the shared origin slot stays held after headers until the body finishes", async () => {
  const started = Promise.withResolvers();
  let stream;
  const calls = [];
  const acquire = createRecipeAcquirer((url) => {
    calls.push(url);
    if (url.endsWith("/about")) return new Response(Buffer.from(lineup));
    return new Response(
      new ReadableStream({
        start(controller) {
          stream = controller;
          started.resolve();
        },
      }),
    );
  });
  const a = acquire(binding, recipe);
  await started.promise;
  const b = { ...binding, bindingId: "another-2027", entryPath: "/about" };
  assert.deepEqual((await acquire(b, recipe)).failures, [{ reason: "originBusy", stepId: "home" }]);
  assert.deepEqual(calls, [origin + "/edition"]);
  stream.enqueue(new TextEncoder().encode(lineup));
  stream.close();
  assert.equal((await a).replay.requiredCollectionComplete, true);
  assert.equal((await acquire(b, recipe)).replay.requiredCollectionComplete, true);
  assert.deepEqual(calls, [origin + "/edition", origin + "/about"]);
});

test("native capability feeds the same single- and multi-step replay under mocked HTTPS", async () => {
  const calls = [];
  const address = "93.184.215.14";
  const request = createNativeRecipeRequest(
    binding,
    async () => [{ address, family: 4 }],
    (http, receive) => {
      assert.equal(http.hostname, address);
      assert.equal(http.servername, "festival.example");
      calls.push(http.path);
      const body =
        http.path === "/edition" ? home : '{"year":2027,"organizer":"Fixture Organizer"}';
      const message = Object.assign(Readable.from([Buffer.from(body)]), {
        statusCode: 200,
        headers: {},
      });
      queueMicrotask(() => receive(message));
      return new EventEmitter();
    },
  );
  const acquire = createRecipeAcquirer(request);
  const single = await acquire(binding, recipe);
  const multi = await acquire(binding, linkedRecipe);
  assert.deepEqual(calls, ["/edition", "/edition", "/about"]);
  assert.deepEqual(single.failures, []);
  assert.deepEqual(multi.failures, []);
  assert.deepEqual(single.replay.observations.lineup.value, ["A & B"]);
  assert.equal(multi.replay.observations.organizerName.value, "Fixture Organizer");
});
