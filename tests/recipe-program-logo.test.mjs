import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import {
  executeProgramRepair,
  inspectProgramRepair,
  textSha256,
} from "../scripts/program-repair-command.mjs";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
} from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import { runnerForBinding } from "../lib/ingestion/recipe-program/runner.ts";
import {
  captureStorageManifest,
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://official.example.test";
const url = "https://static.example.test/image.png";
const image = Buffer.from("89504e470d0a1a0a0001ff", "hex");
const sha256 = createHash("sha256").update(image).digest("hex");
const logo = { parentPath: "/detail", selector: ".mark", sha256, contentType: "image/png" };
const route = { url, format: "json", logo };
const html = '<img class="mark" src="' + url + '">';
const scope = {
  version: 1,
  bindingId: "pages",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
  pageSequence: {
    maxPages: 3,
    routes: [{ path: "/detail", format: "html" }, route],
    discovery:
      'function parse({documents:d}){return {next:d.length===1?[{parent:0,path:"/detail"}]:' +
      'd.length===2?[{parent:1,url:"' +
      url +
      '"}]:[]}}',
  },
};
const recipe = {
  version: 2,
  recipeId: "pages",
  revision: 1,
  engine: "quickjs-wasm-v1",
  source: "function parse({documents}) {return JSON.parse(documents[2].body)}",
};
const now = "2026-04-04T10:00:00.000Z";
const expiry = "2026-04-05T10:00:00.000Z";
async function collect({
  body = image,
  mime = "image/png",
  detail = html,
  binding = scope,
  status = 200,
} = {}) {
  const costs = [];
  const budget = createLocalRecipeOriginBudget(() => Date.parse(now));
  const request = createNativeRecipeRequest(
    binding,
    async () => [{ address: "93.184.215.14", family: 4 }],
    (options, receive) => {
      const target = "https://" + options.servername + options.path;
      const asset = target === url;
      if (asset) assert.equal(options.headers.accept, "image/png");
      const content = asset ? body : Buffer.from(target === origin + "/" ? "entry" : detail);
      const headers = asset
        ? mime
          ? { "content-type": mime }
          : {}
        : { "content-type": "text/html" };
      const message = Readable.from(content instanceof ReadableStream ? content : [content]);
      queueMicrotask(() =>
        receive(Object.assign(message, { statusCode: asset ? status : 200, headers })),
      );
      return new EventEmitter();
    },
  );
  const result = await createProgramAcquirer(
    request,
    async (host) => {
      costs.push(host);
      return budget(host);
    },
    () => Date.parse(now),
  )(binding);
  return { ...result, costs };
}

test("a reviewed logo projects only the approved digest and retains the actual PNG receipt", async () => {
  const binding = recipeBinding.parse(scope);
  const { captures, acquisition, failures, costs } = await collect();
  assert.deepEqual(failures, []);
  assert.deepEqual(costs, [origin, origin, new URL(url).origin]);
  assert.deepEqual(acquisition.at(-1), {
    requestedUrl: url,
    finalUrl: url,
    contentType: "image/png",
    redirects: [],
    status: 200,
    logo: { bytes: image.length, sha256 },
  });
  assert.deepEqual(captures.at(-1), {
    url,
    observedAt: now,
    format: "json",
    body: JSON.stringify({ url, sha256 }),
  });
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  const input = programCaptureInput(binding, captures, proof);
  assert.deepEqual(await runnerForBinding(binding)(recipe.source, input), {
    status: "parsed",
    value: { url, sha256 },
  });
  const seal = (receipts) =>
    prepareProgramCaptureSet(binding, recipe, captures, expiry, receipts, undefined, proof);
  const sealed = seal(acquisition);
  const stored = captureStorageManifest(sealed.manifest);
  const replay = () =>
    verifySealedProgramCaptures(
      binding,
      recipe,
      sealed.sha256,
      stored,
      captures,
      now,
      undefined,
      proof,
    );
  assert.equal(replay().status, "verified");
  stored.documents.at(-1)[8].bytes++;
  assert.equal(replay().status, "invalid");
  for (const mutation of [
    { contentType: "application/json", logo: undefined },
    { logo: { bytes: 256001, sha256 } },
    { logo: { bytes: image.length, sha256: "a".repeat(64) } },
  ])
    assert.throws(() => seal(acquisition.with(2, { ...acquisition[2], ...mutation })));
  const body = JSON.stringify({ url, sha256: "b".repeat(64) });
  await assert.rejects(
    proveProgramHtmlChainCaptures(binding, captures.with(2, { ...captures[2], body })),
  );
  input.documents[2].body = body;
  assert.deepEqual(await runnerForBinding(binding)(recipe.source, input), {
    status: "failed",
    reason: "invalidInput",
  });
});

test("neither a generic pin nor a guest can bypass the exact approved logo parent", async () => {
  const rule = (c) => ({
    ...scope,
    pageSequence: { ...scope.pageSequence, routes: [{ ...route, ...c }] },
  });
  for (const change of [
    { url: "http://static.example.test/image.png" },
    { url: "https://127.0.0.1/image.png" },
    { url: url + "?v=1" },
    { url: url + ".js" },
    { format: "html" },
    { logo: { ...logo, contentType: "application/octet-stream" } },
    { logo: { ...logo, sha256: "abc" } },
    { logo: { ...logo, parentPath: "/../detail" } },
    { logo: { ...logo, selector: "*" } },
  ])
    assert.equal(recipeBinding.safeParse(rule(change)).success, false);
  for (const other of [
    { url, format: "json" },
    { ...route, url: "https://other.example.test/image.png" },
  ]) {
    assert.equal(
      recipeBinding.safeParse({
        ...scope,
        pageSequence: { ...scope.pageSequence, routes: [route, other] },
      }).success,
      false,
    );
  }
  let resolved = 0;
  const native = createNativeRecipeRequest(scope, async () => {
    resolved++;
    return [];
  });
  const tryParent = (parentUrl, body, target = url) =>
    native(target, {
      signal: AbortSignal.timeout(1000),
      linkedHtmlParent: { url: parentUrl, body, format: "html", observedAt: now },
    });
  for (const detail of [
    html + html,
    "<p>Missing</p>",
    html.replace(".png", ".png?other"),
    "<div hidden>" + html + "</div>",
    '<base href="/">' + html,
    html.replace("<img", "<img aria-hidden=true"),
  ]) {
    await assert.rejects(tryParent(origin + "/detail", detail), /outside its registered binding/);
  }
  await assert.rejects(tryParent(origin + "/", html), /outside its registered binding/);
  await assert.rejects(
    tryParent(origin + "/detail", html, url + "?other"),
    /outside its registered binding/,
  );
  assert.equal(resolved, 0);
  await assert.rejects(tryParent(origin + "/detail", html), /public addresses/);
  assert.equal(resolved, 1);
  for (const discovery of [
    scope.pageSequence.discovery.replace("parent:1", "parent:0"),
    scope.pageSequence.discovery.replace("d.length===2", "d.length===42"),
  ]) {
    const binding = { ...scope, pageSequence: { ...scope.pageSequence, discovery } };
    const { costs, failures } = await collect({ binding });
    assert.equal(failures[0].reason, "linkEvidence");
    assert.deepEqual(costs, [origin, origin]);
  }
});

test("reject mismatched binary, media, size and HTTP evidence without partial captures", async () => {
  for (const [changes, reason] of [
    [{ body: Buffer.concat([image, Buffer.of(42)]) }, "linkEvidence"],
    [{ body: new Uint8Array(256001) }, "bodyTooLarge"],
    [{ body: Buffer.from("not PNG") }, "invalidEncoding"],
    [{ detail: "<div hidden>" + html + "</div>" }, "linkEvidence"],
    [{ mime: "application/json" }, "unexpectedContentType"],
    [{ mime: null }, "unexpectedContentType"],
    [{ status: 302 }, "http"],
  ]) {
    const { failures, captures, acquisition } = await collect(changes);
    assert.equal(failures[0]?.reason, reason);
    assert.deepEqual([captures, acquisition], [[], []]);
  }
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(image.subarray(0, 3));
      controller.enqueue(image.subarray(3));
      controller.close();
    },
  });
  assert.deepEqual((await collect({ body })).failures, []);
});

test("repair compares each JSON projection with the bound digest and the preceding parent", async () => {
  const event = {
    kind: "recipe",
    profile: "program-repair",
    notice: "parser_error",
    eventId: "a".repeat(64),
    sourceId: "source-id",
    attemptId: "8425af65-1931-4218-8518-1e906548f177",
    failureAuditId: "failure-audit",
  };
  const artifact = (text) => ({ text, sha256: textSha256(text) });
  const { captures } = await collect();
  const sample = (docs) => {
    const pages = docs.map(({ url, format, body, observedAt }, i) => ({
      role: i ? "page-" + i : "entry",
      url,
      format,
      observedAt,
      ...artifact(body),
    }));
    return {
      ...artifact(docs[0].body),
      observedAt: now,
      extraDocuments: pages.slice(1),
      sequenceSha256: textSha256(
        JSON.stringify(pages.map((p) => [p.role, p.url, p.format, p.observedAt, p.sha256])),
      ),
    };
  };
  const inspect = (docs) =>
    executeProgramRepair("", [], { operation: inspectProgramRepair, event }, () => ({
      status: 0,
      stdout: JSON.stringify({
        status: "readyDocuments",
        eventId: event.eventId,
        caseId: "case",
        editionYear: 2027,
        sourceUrl: origin + "/",
        generation: 1,
        revision: 1,
        program: artifact(recipe.source),
        pageSequence: { maxPages: 3, routes: scope.pageSequence.routes },
        healthy: sample(captures),
        failed: sample(docs),
      }),
    }));
  assert.deepEqual(inspect(captures).failed, sample(captures));
  for (const docs of [
    captures.slice(0, 2),
    [captures[0], captures[2], captures[1]],
    captures.with(2, { ...captures[2], body: "{}" }),
  ]) {
    assert.throws(() => inspect(docs), /Invalid page sequence repair/);
  }
});
