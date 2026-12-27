import assert from "node:assert/strict";
import { test } from "node:test";
import { PROGRAM_PAGE_BYTES } from "../lib/ingestion/program-budgets.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";

const origin = "https://festival.example";
const binding = {
  version: 1,
  bindingId: "example-2027",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/edition",
  documentPaths: ["/edition"],
};
const otherPage = {
  ...binding,
  bindingId: "another-2027",
  entryPath: "/about",
  documentPaths: ["/about"],
};
const page = "<h1>2027</h1><p>A &amp; B</p>";
const html = { headers: { "Content-Type": "text/html" } };
const acquirer = (request, now = Date.now) =>
  createProgramAcquirer(request, createLocalRecipeOriginBudget(now), now);
const denied = (failure) => ({
  captures: [],
  acquisition: [],
  failures: [{ ...failure, stepId: "entry" }],
});

test("a capture keeps the exact body and only bounded response provenance", async () => {
  const observedAt = "2026-12-03T00:00:00.000Z";
  const headers = {
    "Content-Type": "Text/HTML; charset=UTF-8",
    "Set-Cookie": "session=not-for-retention",
  };
  const acquire = acquirer(
    (url, options) => {
      assert.equal(url, origin + "/edition");
      assert.equal(options.redirect, "manual");
      assert.equal(options.signal.aborted, false);
      return new Response(page, { headers });
    },
    () => Date.parse(observedAt),
  );
  const url = origin + "/edition";
  assert.deepEqual(await acquire(binding), {
    captures: [{ url, observedAt, format: "html", body: page }],
    acquisition: [
      { requestedUrl: url, finalUrl: url, redirects: [], status: 200, contentType: "text/html" },
    ],
    failures: [],
  });
});

test("a page with an unreadable media type is not captured", async () => {
  const acquire = acquirer(() => new Response(page, { headers: { "Content-Type": "image/png" } }));
  assert.deepEqual(await acquire(binding), denied({ reason: "unexpectedContentType" }));
});

test("shared origin limits actual starts and honors Retry-After across revision changes", async () => {
  let now = Date.parse("2026-12-03T00:00:00Z");
  const started = now;
  const calls = [];
  const held = Promise.withResolvers();
  const acquire = acquirer(
    async (url) => {
      calls.push([url.slice(origin.length), now - started]);
      return url.endsWith("/edition") ? held.promise : new Response(page, html);
    },
    () => now,
  );
  const first = acquire(binding);
  assert.deepEqual(await acquire(otherPage), denied({ reason: "originBusy" }));
  now += 1_000;
  held.resolve(new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
  assert.deepEqual(await first, denied({ reason: "http", status: 429 }));
  const newRevision = { ...otherPage, revision: 2 };
  const paused = denied({ reason: "originPaused", retryAt: started + 31_000 });
  for (const elapsed of [2_000, 30_000]) {
    now = started + elapsed;
    assert.deepEqual(await acquire(newRevision), paused);
  }
  assert.deepEqual(calls, [["/edition", 0]]);
  now = started + 31_000;
  assert.deepEqual((await acquire(newRevision)).failures, []);
  assert.deepEqual(calls, [
    ["/edition", 0],
    ["/about", 31_000],
  ]);
});

test("an invalid binding starts no request and a redirect is not followed", async () => {
  const calls = [];
  const acquire = acquirer((url) => {
    calls.push(url);
    return Response.redirect(origin + "/about");
  });
  await assert.rejects(acquire({ ...binding, documentPaths: ["/about"] }));
  assert.deepEqual(calls, []);
  assert.deepEqual(await acquire(binding), denied({ reason: "http", status: 302 }));
  assert.deepEqual(calls, [origin + "/edition"]);
});

test("oversized or invalid byte input cannot become captured evidence", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(PROGRAM_PAGE_BYTES));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  let response = new Response(body, html);
  const acquire = acquirer(() => response);
  assert.deepEqual(await acquire(binding), denied({ reason: "bodyTooLarge" }));
  assert.equal(cancelled, true);
  response = new Response(new Uint8Array([0xc3]), html);
  assert.deepEqual(await acquire(binding), denied({ reason: "invalidEncoding" }));
});

test("the shared origin slot stays held after headers until the body finishes", async () => {
  const started = Promise.withResolvers();
  let stream;
  const calls = [];
  const acquire = acquirer((url) => {
    calls.push(url);
    if (url.endsWith("/about")) return new Response(page, html);
    return new Response(
      new ReadableStream({
        start(controller) {
          stream = controller;
          started.resolve();
        },
      }),
      html,
    );
  });
  const first = acquire(binding);
  await started.promise;
  assert.deepEqual(await acquire(otherPage), denied({ reason: "originBusy" }));
  assert.deepEqual(calls, [origin + "/edition"]);
  stream.enqueue(new TextEncoder().encode(page));
  stream.close();
  assert.deepEqual((await first).failures, []);
  assert.deepEqual((await acquire(otherPage)).failures, []);
  assert.deepEqual(calls, [origin + "/edition", origin + "/about"]);
});
