import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createRecipeAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";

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

test("partial and encoded HTTP success never become capture input", async () => {
  for (const fixture of [
    { status: 206 },
    { status: 200, headers: { "content-encoding": "gzip" } },
    { status: 200, headers: { "content-type": "Multipart/Byteranges; boundary=fixture" } },
  ]) {
    const mock = transport(fixture);
    const request = createNativeRecipeRequest(binding, async () => [publicV4], mock.get);
    await assert.rejects(request(entry, options()), /complete, unencoded HTTP 200/);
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
