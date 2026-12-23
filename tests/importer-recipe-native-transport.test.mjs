import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { RECIPE_PROGRAM_ENGINE } from "../lib/ingestion/recipe-program/protocol.ts";
import {
  createProgramAcquirer,
  createRecipeAcquirer,
} from "../lib/ingestion/recipes/acquisition.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding, validateRecipePair } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://festival.example";
const entry = origin + "/edition";
const binding = {
  version: 1,
  bindingId: "example-2027",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/edition",
  documentPaths: ["/edition", "/about"],
};
const options = () => ({ redirect: "manual", signal: new AbortController().signal });
const v4 = (address) => ({ address, family: 4 });
const v6 = (address) => ({ address, family: 6 });
const publicV4 = v4("93.184.215.14");
const publicV6 = v6("2606:2800:220:1:248:1893:25c8:1946");
const programBinding = {
  ...binding,
  documentPaths: [binding.entryPath],
  entryFetchPath: "/direct/",
};
const program = {
  version: 2,
  recipeId: binding.bindingId,
  revision: binding.revision,
  engine: RECIPE_PROGRAM_ENGINE,
  source: "function parse(input) { return { url: input.documents[0].url }; }",
};

function transport({ status = 200, headers = {}, body = "Fixture" } = {}) {
  const calls = [];
  return {
    calls,
    get(init, receive) {
      calls.push(init);
      const message = Object.assign(Readable.from([Buffer.from(body)]), {
        statusCode: status,
        headers,
      });
      queueMicrotask(() => receive(message));
      return new EventEmitter();
    },
  };
}

test("single pinned direct HTTPS GET uses the registered name for Host and certificate verification", async () => {
  const mock = transport({ headers: { "content-type": "text/html" } });
  const calls = [];
  const request = createNativeRecipeRequest(
    binding,
    async (hostname) => {
      calls.push(hostname);
      return [publicV6, publicV4];
    },
    mock.get,
  );
  const opts = options();
  const response = await request(entry, opts);
  assert.equal(await response.text(), "Fixture");
  assert.equal(response.headers.get("content-type"), "text/html");
  assert.deepEqual(calls, ["festival.example"]);
  assert.equal(mock.calls.length, 1);
  const [http] = mock.calls;
  assert.equal(http.hostname, publicV6.address);
  assert.equal(http.family, 6);
  assert.equal(http.port, 443);
  assert.equal(http.servername, calls[0]);
  assert.equal(http.rejectUnauthorized, true);
  assert.equal(http.agent, false);
  assert.equal(http.path, "/edition");
  assert.equal(http.signal, opts.signal);
  assert.equal(http.headers.host, calls[0]);
  assert.equal(http.headers["accept-encoding"], "identity");
});

test("a pinned .js ticket feed accepts JSON data only, including through sealed replay", async () => {
  const url = origin + "/stock.js";
  const ticketSupplement = { url, purchaseUrl: origin + "/tickets", role: "stock", format: "json" };
  const pair = { ...programBinding, ticketSupplement };
  const now = "2026-12-10T09:00:00.000Z";
  const clock = () => Date.parse(now);
  const verified = { ...program, verification: program.source };
  const collect = (body, type, target = url) =>
    createProgramAcquirer(
      async (address) =>
        address === target
          ? new Response(body, { headers: { "content-type": type } })
          : new Response("entry", { headers: { "content-type": "text/html" } }),
      createLocalRecipeOriginBudget(clock),
      clock,
    )({ ...pair, ticketSupplement: { ...ticketSupplement, url: target } });
  const prepare = (docs, receipts) =>
    prepareProgramCaptureSet(pair, verified, docs, "2026-12-11T09:00:00.000Z", receipts);
  for (const type of ["application/javascript", "text/javascript", "application/json"]) {
    const { captures, acquisition } = await collect('{"available":false}', type);
    assert.equal(captures.at(-1)?.format, "json");
    const { sha256, manifest } = prepare(captures, acquisition);
    assert.equal(
      verifySealedProgramCaptures(pair, verified, sha256, manifest, captures, now).status,
      "verified",
    );
    assert.throws(() =>
      prepare([captures[0], { ...captures[1], body: "callback({})" }], acquisition),
    );
  }
  for (const body of ["null", "true", "1", "{}", "callback({})", "[];"]) {
    const { captures } = await collect(body, "text/javascript");
    assert.equal(captures.length, body === "{}" ? 2 : 0);
  }
  assert.equal((await collect("[]", "text/javascript")).captures.length, 2);
  assert.deepEqual((await collect("{}", "text/javascript", origin + "/stock")).captures, []);
  assert.deepEqual((await collect("{}", "text/html")).captures, []);
});

test("the approved ticket document owns its exact GET, budget, identity and sealed proof", async () => {
  const url = "https://inventory.example.test/passes?category=271";
  const purchaseUrl = "https://orders.example.test/checkout";
  const ticketSupplement = { url, purchaseUrl, role: "stock", format: "html" };
  const pair = { ...programBinding, ticketSupplement };
  const target = origin + programBinding.entryFetchPath;
  for (const change of [
    { role: "entry" },
    { method: "POST" },
    { headers: {} },
    { format: "text" },
    { url: entry },
    { url: target },
    { url: url + "&cat=1" },
    { url: url + "#x" },
    { url: "https://127.0.0.1/pass" },
    { url: "https://user@catalog.example.test/pass" },
    { purchaseUrl: "http://orders.example.test/" },
    { primary: { role: "stock", targetPath: "/feed" } },
  ])
    assert(
      !recipeBinding.safeParse({ ...pair, ticketSupplement: { ...ticketSupplement, ...change } })
        .success,
    );
  const mock = transport({ headers: { "content-type": "text/html" } });
  const hosts = [];
  const request = createNativeRecipeRequest(
    pair,
    async (host) => {
      hosts.push(host);
      return [publicV4];
    },
    mock.get,
  );
  const parent = {
    url: entry,
    format: "html",
    body: "Fixture",
    observedAt: "2026-12-10T09:00:00.000Z",
  };
  await assert.rejects(request(url, options()));
  for (const address of [entry, purchaseUrl, url + "1", new URL(url).origin + "/passes"])
    await assert.rejects(request(address, { ...options(), linkedHtmlParent: parent }));
  assert.deepEqual(hosts, []);
  const now = () => Date.parse(parent.observedAt);
  const calls = [];
  const budget = createLocalRecipeOriginBudget(now);
  const acquire = createProgramAcquirer(
    request,
    (origin) => {
      calls.push(origin);
      return budget(origin);
    },
    now,
  );
  const { captures, acquisition, failures } = await acquire(pair);
  assert.deepEqual(failures, []);
  assert.deepEqual(calls, [origin, new URL(url).origin]);
  assert.deepEqual(hosts, [new URL(origin).hostname, new URL(url).hostname]);
  const [first, child] = mock.calls;
  assert.equal(first.signal, child.signal);
  assert.equal(child.headers.host, hosts[1]);
  assert.equal(child.servername, hosts[1]);
  assert.equal(child.path, "/passes?category=271");
  assert.equal(child.rejectUnauthorized, true);
  assert.deepEqual(
    captures.map((item) => item.url),
    [entry, url],
  );
  assert.deepEqual(
    acquisition.map((item) => item.finalUrl),
    [target, url],
  );
  const expires = "2026-12-11T09:00:00.000Z";
  const verified = { ...program, verification: program.source };
  const sealed = prepareProgramCaptureSet(pair, verified, captures, expires, acquisition);
  const replay = (binding, evidence) =>
    verifySealedProgramCaptures(
      binding,
      verified,
      sealed.sha256,
      sealed.manifest,
      evidence,
      parent.observedAt,
    );
  assert.equal(replay(pair, captures).status, "verified");
  assert.equal(
    replay(pair, [captures[0], { ...captures[1], body: "different" }]).status,
    "invalid",
  );
  assert.equal(
    replay({ ...pair, ticketSupplement: { ...ticketSupplement, url: purchaseUrl } }, captures)
      .status,
    "invalid",
  );
  assert.throws(() =>
    prepareProgramCaptureSet(pair, verified, captures, expires, [
      acquisition[0],
      { ...acquisition[1], finalUrl: purchaseUrl },
    ]),
  );
  const paused = createProgramAcquirer(
    async (address) =>
      address === target
        ? new Response("entry", { headers: { "content-type": "text/html" } })
        : new Response(null, { status: 429, headers: { "retry-after": "120" } }),
    budget,
    now,
  );
  assert.equal((await paused(pair)).failures[0].reason, "http");
  const held = await acquire(pair);
  assert.equal(held.failures[0].stepId, "stock");
  assert.equal(held.failures[0].reason, "originPaused");
  assert.deepEqual(held.captures, []);
  assert.deepEqual(hosts.slice(2), [new URL(origin).hostname]);
});

test("an executable entry keeps the logical source and seals the sole explicit HTTPS request", async () => {
  const target = origin + programBinding.entryFetchPath;
  const observedAt = "2026-12-10T09:00:00.000Z";
  const expiresAt = "2026-12-11T09:00:00.000Z";
  const now = () => Date.parse(observedAt);
  const mock = transport({ headers: { "content-type": "text/html" } });
  const request = createNativeRecipeRequest(programBinding, async () => [publicV4], mock.get);
  await assert.rejects(request(entry, options()), /outside its registered binding/);
  assert.deepEqual(mock.calls, []);
  const acquire = createProgramAcquirer(request, createLocalRecipeOriginBudget(now), now);
  await assert.rejects(acquire(programBinding, target), /outside its bound public routes/);
  const { captures, acquisition, failures } = await acquire(programBinding, entry);
  assert.deepEqual(failures, []);
  assert.deepEqual(
    mock.calls.map(({ path }) => path),
    [programBinding.entryFetchPath],
  );
  assert.deepEqual(captures, [{ url: entry, observedAt, format: "html", body: "Fixture" }]);
  assert.deepEqual(programCaptureInput(programBinding, captures).documents, [
    { ...captures[0], stepId: "entry" },
  ]);
  assert.deepEqual(acquisition, [
    {
      requestedUrl: target,
      finalUrl: target,
      status: 200,
      redirects: [],
      contentType: "text/html",
    },
  ]);

  const sealed = prepareProgramCaptureSet(
    programBinding,
    program,
    captures,
    expiresAt,
    acquisition,
  );
  assert.equal(sealed.manifest.version, 3);
  assert.equal(sealed.manifest.documents[0].url, entry);
  assert.equal(sealed.manifest.documents[0].sha256, sha256Text("Fixture"));
  assert.deepEqual(sealed.manifest.documents[0].acquisition, acquisition[0]);
  const verify = (bound, manifest = sealed.manifest, payload = captures) =>
    verifySealedProgramCaptures(
      bound,
      program,
      sha256Text(JSON.stringify(manifest)),
      manifest,
      payload,
      observedAt,
    );
  assert.equal(verify(programBinding).status, "verified");
  assert.equal(verify({ ...programBinding, entryFetchPath: "/different/" }).status, "invalid");
  assert.equal(
    verify(programBinding, sealed.manifest, [{ ...captures[0], url: target }]).status,
    "invalid",
  );

  for (const [requestedUrl, finalUrl] of [
    [entry, entry],
    [target, entry],
    [origin + "/another/", origin + "/another/"],
    ["https://other.example/direct/", "https://other.example/direct/"],
  ]) {
    const altered = { ...acquisition[0], requestedUrl, finalUrl };
    assert.throws(() =>
      prepareProgramCaptureSet(programBinding, program, captures, expiresAt, [altered]),
    );
    const manifest = structuredClone(sealed.manifest);
    manifest.documents[0].acquisition = altered;
    assert.equal(verify(programBinding, manifest).status, "invalid");
    assert.equal(verify(programBinding, manifest, []).status, "invalid");
  }
});

test("an executable entry fetch path is single-document, same-origin and never follows Location", async () => {
  for (const entryFetchPath of [
    binding.entryPath,
    "//other.example/",
    "https://other.example/",
    "/direct/?query",
    "/direct/#fragment",
    "/./direct/",
    "/direct/%2e%2e/",
  ]) {
    assert.equal(recipeBinding.safeParse({ ...programBinding, entryFetchPath }).success, false);
  }
  assert.equal(recipeBinding.safeParse({ ...binding, entryFetchPath: "/direct/" }).success, false);
  const declarative = {
    version: 1,
    recipeId: binding.bindingId,
    revision: binding.revision,
    steps: [
      {
        id: "entry",
        access: { kind: "entry" },
        format: "html",
        edition: { kind: "html", selector: "h1" },
        fields: { lineup: { kind: "html", selector: "li" } },
      },
    ],
  };
  assert.throws(() => validateRecipePair(programBinding, declarative), /executable/i);
  const mock = transport({ status: 302, headers: { location: origin + "/next/" } });
  const request = createNativeRecipeRequest(programBinding, async () => [publicV4], mock.get);
  const acquire = createProgramAcquirer(request, createLocalRecipeOriginBudget(Date.now));
  const result = await acquire(programBinding);
  assert.deepEqual(
    mock.calls.map(({ path }) => path),
    [programBinding.entryFetchPath],
  );
  assert.deepEqual(result, {
    captures: [],
    acquisition: [],
    failures: [{ stepId: "entry", reason: "http", status: 302 }],
  });
});

test("binding grants only exact HTTPS paths before any DNS activity", async () => {
  const fail = async () => assert.fail("DNS must not run");
  const request = createNativeRecipeRequest(binding, fail, () => assert.fail("no request"));
  for (const url of [
    origin + "/other",
    entry + "?q=1",
    entry + "#part",
    entry + "/",
    entry.replace("https:", "http:"),
    entry.replace("festival.example", "other.example"),
  ]) {
    await assert.rejects(request(url, options()), /outside its registered binding/);
  }
  for (const invalidOrigin of ["https://127.0.0.1", "https://[::1]", origin + ":1443"]) {
    assert.throws(() => createNativeRecipeRequest({ ...binding, origin: invalidOrigin }, fail));
  }
});

test("non-public, misclassified and empty DNS answers fail closed", async () => {
  const noRequest = () => assert.fail("DNS validation must precede the request");
  const denied = [
    v4("0.0.0.0"),
    v4("10.0.0.1"),
    v4("100.64.0.1"),
    v4("127.0.0.1"),
    v4("169.254.169.254"),
    v4("172.16.0.1"),
    v4("192.168.0.1"),
    v4("239.0.0.1"),
    v6("::1"),
    v6("::ffff:127.0.0.1"),
    v6("::ffff:93.184.215.14"),
    v6("64:ff9b::a00:1"),
    v6("2001:0::1"),
    v6("2002:7f00:1::1"),
    v6("2001:db8::1"),
    v6("fc00::1"),
    v6("fe80::1%lo"),
    v6("ff00::1"),
    v6(publicV4.address),
  ];
  for (const answers of [[], ...denied.map((address) => [publicV4, address])]) {
    const request = createNativeRecipeRequest(binding, async () => answers, noRequest);
    await assert.rejects(request(entry, options()), /exclusively to public addresses/);
  }
});

test("a later request revalidates changed answers instead of reusing the first pin", async () => {
  const mock = transport();
  const answers = [[publicV4], [v4("192.168.0.1")]];
  const request = createNativeRecipeRequest(binding, async () => answers.shift(), mock.get);
  assert.equal(await (await request(entry, options())).text(), "Fixture");
  await assert.rejects(request(origin + "/about", options()), /exclusively to public addresses/);
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].hostname, publicV4.address);
});

test("redirects are not followed and Retry-After flows to the existing acquirer", async () => {
  for (const status of [302, 304, 429, 503]) {
    const mock = transport({
      status,
      headers: { location: origin + "/about", "retry-after": "60" },
    });
    const request = createNativeRecipeRequest(binding, async () => [publicV4], mock.get);
    const response = await request(entry, options());
    assert.equal(response.status, status);
    assert.equal(response.headers.get("retry-after"), "60");
    assert.equal(response.headers.get("location"), null);
    await response.body?.cancel();
    assert.equal(mock.calls.length, 1);
  }
});

test("the identity content coding is accepted regardless of case", async () => {
  for (const encoding of ["identity", "Identity", "IDENTITY"]) {
    const mock = transport({ headers: { "content-encoding": encoding } });
    const request = createNativeRecipeRequest(binding, async () => [publicV4], mock.get);
    assert.equal(await (await request(entry, options())).text(), "Fixture");
    assert.equal(mock.calls.length, 1);
  }
});

test("a gzip response is decoded within the document limit and a damaged one fails", async () => {
  const bound = recipeBinding.parse(programBinding);
  const collect = (body) => {
    const mock = transport({
      headers: { "content-type": "text/html", "content-encoding": "GZIP" },
      body,
    });
    const request = createNativeRecipeRequest(bound, async () => [publicV4], mock.get);
    return createProgramAcquirer(
      request,
      createLocalRecipeOriginBudget(() => Date.now()),
    )(bound);
  };
  const page = "<p>Eurockéennes 2027</p>";
  const read = await collect(gzipSync(page));
  assert.deepEqual(read.failures, []);
  assert.equal(read.captures[0].body, page);
  const large = gzipSync("a".repeat(12_000_000));
  assert.ok(large.length < 20_000);
  assert.equal((await collect(large)).failures[0].reason, "bodyTooLarge");
  assert.equal((await collect(gzipSync(page).subarray(0, 20))).failures[0].reason, "transport");
  assert.equal((await collect(page)).failures[0].reason, "transport");
});

test("partial and encoded HTTP success never become capture input", async () => {
  for (const fixture of [
    { status: 206 },
    { status: 200, headers: { "content-encoding": "br" } },
    { status: 200, headers: { "content-type": "Multipart/Byteranges; boundary=fixture" } },
  ]) {
    const mock = transport(fixture);
    const request = createNativeRecipeRequest(binding, async () => [publicV4], mock.get);
    await assert.rejects(request(entry, options()), /complete, readable HTTP 200/);
    assert.equal(mock.calls.length, 1);
  }
});

test("a range response mislabeled HTTP 200 cannot become a fresh lineup observation", async () => {
  const mock = transport({
    headers: { "content-range": "bytes 0-48/200", "content-type": "text/html" },
    body: '<h1 id="year">2027</h1><p class="artist">A Band</p>',
  });
  const reader = (selector) => ({ kind: "html", selector });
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
  const acquire = createRecipeAcquirer(
    createNativeRecipeRequest(binding, async () => [publicV4], mock.get),
  );
  const result = await acquire(binding, recipe);
  assert.deepEqual(result.captures, []);
  assert.deepEqual(result.failures, [{ reason: "transport", stepId: "home" }]);
  assert.equal(result.replay.requiredCollectionComplete, false);
  assert.deepEqual(result.replay.observations, {});
  assert.equal(mock.calls.length, 1);
});

test("abort stops waiting for DNS and a late answer cannot start a request", async () => {
  const dns = Promise.withResolvers();
  const request = createNativeRecipeRequest(
    binding,
    () => dns.promise,
    () => {
      assert.fail("aborted resolution must not open a socket");
    },
  );
  const controller = new AbortController();
  const pending = request(entry, { redirect: "manual", signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  dns.resolve([publicV4]);
});

test("an early connection close cannot stall acquisition", async () => {
  const request = createNativeRecipeRequest(
    binding,
    async () => [publicV4],
    () => {
      const connection = new EventEmitter();
      queueMicrotask(() => connection.emit("close"));
      return connection;
    },
  );
  await assert.rejects(request(entry, options()), /closed before a response/);
});
