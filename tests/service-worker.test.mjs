import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

async function loadWorker({ fetchImpl, cachesImpl, clientsImpl, showNotification } = {}) {
  const listeners = {};
  const context = {
    module: { exports: {} },
    URL,
    Headers,
    Request,
    Response,
    Blob,
    AbortSignal,
    setTimeout: () => undefined,
    clearTimeout: () => undefined,
    fetch: fetchImpl || (() => Promise.reject(new TypeError("offline"))),
    caches: cachesImpl || { open: async () => ({ match: async () => new Response("offline") }) },
    self: {
      location: { origin: "https://festivals.test" },
      skipWaiting: async () => {},
      clients: clientsImpl || { claim: async () => {} },
      registration: { scope: "https://festivals.test/", showNotification },
      addEventListener: (name, fn) => {
        listeners[name] = fn;
      },
    },
  };
  vm.runInNewContext(await readFile(new URL("../public/sw.js", import.meta.url), "utf8"), context);
  return { helpers: context.module.exports, listeners };
}

test("install stamps the offline shell and warms a revision-aware DB catalogue that survives offline", async () => {
  const { cache, caches } = memoryCache();
  let online = true;
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async (request) => {
      if (!online) throw new TypeError("offline");
      if (request instanceof Request) return catalogReply();
      if (String(request).startsWith("/offline/")) return new Response(null, { status: 404 });
      return new Response("public shell or asset");
    },
  });
  let install;
  listeners.install({
    waitUntil: (promise) => {
      install = promise;
    },
  });
  await install;

  for (const key of await cache.keys()) {
    assert.ok(Number((await cache.match(key)).headers.get("x-festival-radar-cached-at")) > 0);
  }
  assert.equal((await cache.match(CATALOG_URL)).headers.get("etag"), `"${revisionA}"`);
  online = false;
  for (const path of [
    "/manifest.webmanifest",
    "/icons/icon-192.png",
    "/icons/icon-512.png",
    "/icons/icon-maskable-512.png",
    "/offline-trips.mjs",
  ]) {
    const response = await dispatch(listeners, new Request(`https://festivals.test${path}`));
    assert.equal(
      await response.text(),
      "public shell or asset",
      `${path} remains available offline`,
    );
  }
  const navigation = await dispatch(listeners, {
    method: "GET",
    url: "https://festivals.test/festivals/a",
    mode: "navigate",
  });
  assert.equal(await navigation.text(), "public shell or asset");
  for (const url of [CATALOG_URL, `${CATALOG_URL}/`]) {
    const response = await dispatch(listeners, new Request(url));
    assert.equal(response.headers.get("x-catalog-revision"), revisionA);
    assert.deepEqual(await response.json(), payload());
  }
});

test("asset eviction keeps the installed trip shell, module and public catalogue available offline", async () => {
  const { cache, caches } = memoryCache();
  let online = true;
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async (request) => {
      if (!online) throw new TypeError("offline");
      if (request instanceof Request && request.url === `${CATALOG_URL}/`) return catalogReply();
      return new Response(request.url ?? request);
    },
  });
  let install;
  listeners.install({
    waitUntil: (promise) => {
      install = promise;
    },
  });
  await install;
  for (let index = 0; index < 90; index++) {
    const url = `https://festivals.test/_next/static/chunk-${index}.js`;
    assert.equal(await (await dispatch(listeners, new Request(url))).text(), url);
  }
  assert.equal((await cache.keys()).length, 80);
  assert.equal(await cache.match("/_next/static/chunk-0.js"), undefined);
  assert.ok(await cache.match("/_next/static/chunk-89.js"));
  online = false;
  const navigation = await dispatch(listeners, {
    method: "GET",
    url: "https://festivals.test/festivals/a",
    mode: "navigate",
  });
  assert.equal(await navigation.text(), "/offline.html");
  const shell = await readFile(new URL("../public/offline.html", import.meta.url), "utf8");
  const moduleUrl = shell.match(/offline-trips\.mjs\?shell=\d+/)?.[0];
  assert.ok(moduleUrl, "New HTML must bypass the previous worker's unversioned module cache");
  const module = await dispatch(listeners, new Request(`https://festivals.test/${moduleUrl}`));
  assert.equal(await module.text(), "/offline-trips.mjs");
  assert.deepEqual(await (await dispatch(listeners)).json(), payload());
});

test("worker activation removes only obsolete caches for its scope", async () => {
  const obsolete = "festival-radar-public-v9";
  const current = "festival-radar-public-v17";
  const keys = new Set([obsolete, current, obsolete + ":%2Fradar", "unrelated-app-cache"]);
  const { listeners } = await loadWorker({
    cachesImpl: {
      keys: async () => [...keys],
      delete: async (key) => keys.delete(key),
    },
  });
  let activate;
  listeners.activate({
    waitUntil: (promise) => {
      activate = promise;
    },
  });
  await activate;
  assert.deepEqual([...keys], [current, obsolete + ":%2Fradar", "unrelated-app-cache"]);
});

test("public asset and trip module requests fall back to the network on Cache Storage failure", async () => {
  for (const phase of ["open", "match", "put"]) {
    const { cache, caches } = memoryCache();
    const fail = async () => {
      throw new DOMException("Storage unavailable", "QuotaExceededError");
    };
    if (phase === "open") caches.open = fail;
    else cache[phase] = fail;
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async (request) => new Response(request.url),
    });
    for (const path of ["/_next/static/chunk.js", "/offline-trips.mjs"]) {
      const url = `https://festivals.test${path}`;
      assert.equal(
        await (await dispatch(listeners, new Request(url))).text(),
        url,
        `${phase}: ${path}`,
      );
    }
  }
});

test("private/user APIs and authenticated routes are never cache candidates", async () => {
  const { helpers } = await loadWorker();
  for (const path of ["/api/auth/me", "/api/sync", "/account", "/admin/review", "/notifications"])
    assert.equal(helpers.isPrivatePath(path), true);
  assert.equal(helpers.isPublicAsset(new URL("https://festivals.test/api/auth/me")), false);
});

test("only same-origin allowlisted, successful public responses are cacheable", async () => {
  const { helpers } = await loadWorker();
  assert.equal(helpers.sameOrigin(new URL("https://cdn.example/icon.png")), false);
  assert.equal(helpers.isPublicAsset(new URL("https://festivals.test/_next/static/app.js")), true);
  assert.equal(
    helpers.isPublicAsset(new URL("https://festivals.test/offline/festivals-2027-v1.json")),
    false,
  );
  assert.equal(helpers.cacheable(new Response("missing", { status: 404 })), false);
  assert.equal(helpers.cacheable(new Response("error", { status: 500 })), false);
  assert.equal(
    helpers.cacheable(
      new Response("private", { status: 200, headers: { "cache-control": "private" } }),
    ),
    false,
  );
  assert.equal(
    helpers.cacheable(new Response("ok", { status: 200, headers: { "content-type": "text/css" } })),
    true,
  );
});

test("offline fallback is navigation-only; API and ordinary assets are not type-confused", async () => {
  const { listeners } = await loadWorker();
  let navigationResponse;
  listeners.fetch({
    request: { method: "GET", url: "https://festivals.test/festivals/wacken", mode: "navigate" },
    respondWith: (value) => {
      navigationResponse = value;
    },
  });
  assert.ok(navigationResponse instanceof Promise);
  let apiIntercepted = false;
  listeners.fetch({
    request: { method: "GET", url: "https://festivals.test/api/auth/me", mode: "cors" },
    respondWith: () => {
      apiIntercepted = true;
    },
  });
  assert.equal(apiIntercepted, false);
  let unknownAssetIntercepted = false;
  listeners.fetch({
    request: { method: "GET", url: "https://festivals.test/private.pdf", mode: "cors" },
    respondWith: () => {
      unknownAssetIntercepted = true;
    },
  });
  assert.equal(unknownAssetIntercepted, false);
});

const CATALOG_URL = "https://festivals.test/api/offline/catalog";
const revisionA = "a".repeat(64);
const revisionB = "b".repeat(64);
const payload = (name = "Festival A") => ({
  schemaVersion: 1,
  dataVersion: "festivals-2027-v1",
  editionYear: 2027,
  generatedAt: null,
  timetableStatus: "not-published",
  festivals: [{ slug: "festival-a", name, startDate: null, endDate: null, timetable: [] }],
});
function catalogReply(revision = revisionA, { status = 200, headers = {}, body = payload() } = {}) {
  return new Response(status === 304 ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=0, must-revalidate, no-transform",
      ETag: `"${revision}"`,
      "X-Catalog-Revision": revision,
      ...headers,
    },
  });
}
function memoryCache() {
  const entries = new Map();
  const keyOf = (key) =>
    new URL(typeof key === "string" ? key : key.url, "https://festivals.test").href;
  const cache = {
    put: async (key, response) => {
      entries.set(keyOf(key), response.clone());
    },
    match: async (key) => entries.get(keyOf(key))?.clone(),
    delete: async (key) => entries.delete(keyOf(key)),
    keys: async () => [...entries.keys()],
  };
  return {
    cache,
    caches: { open: async () => cache, keys: async () => [], delete: async () => true },
  };
}
function dispatch(listeners, request = new Request(CATALOG_URL)) {
  let result;
  listeners.fetch({
    request,
    respondWith: (response) => {
      result = response;
    },
  });
  return result;
}
async function seed(cache, response = catalogReply(), storedAt = Date.now()) {
  const headers = new Headers(response.headers);
  headers.set("x-festival-radar-cached-at", String(storedAt));
  await cache.put(
    CATALOG_URL,
    new Response(await response.text(), { status: response.status, headers }),
  );
}

test("initial catalogue fetch is unconditional, anonymous, and saves a body for network failure", async () => {
  const { cache, caches } = memoryCache();
  let online = true;
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async (request) => {
      assert.equal(request.url, `${CATALOG_URL}/`);
      assert.equal(request.credentials, "omit");
      assert.equal(request.cache, "no-store");
      assert.equal(request.redirect, "error");
      if (!online) throw new TypeError("offline");
      assert.equal(request.headers.get("if-none-match"), null);
      return catalogReply();
    },
  });
  // A caller's validator must not cause a bodyless initial response.
  const first = await dispatch(
    listeners,
    new Request(CATALOG_URL, { headers: { "If-None-Match": "*" } }),
  );
  assert.deepEqual(await first.json(), payload());
  assert.ok(await cache.match(CATALOG_URL));
  online = false;
  assert.deepEqual(await (await dispatch(listeners)).json(), payload());
});

test("initial offline catalogue request fails without substituting static JSON or HTML", async () => {
  const { caches } = memoryCache();
  const { listeners } = await loadWorker({ cachesImpl: caches });
  await assert.rejects(dispatch(listeners), /offline/);
});

test("matching 304 returns the saved JSON body and refreshes its retention stamp", async () => {
  const { cache, caches } = memoryCache();
  const oldStamp = Date.now() - 60000;
  await seed(cache, catalogReply(), oldStamp);
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async (request) => {
      assert.equal(request.headers.get("if-none-match"), `"${revisionA}"`);
      return catalogReply(revisionA, { status: 304 });
    },
  });
  const response = await dispatch(listeners);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), payload());
  assert.ok(
    Number((await cache.match(CATALOG_URL)).headers.get("x-festival-radar-cached-at")) > oldStamp,
  );
});

test("a new revision replaces body and validator; a subsequent offline request uses it", async () => {
  const { cache, caches } = memoryCache();
  await seed(cache);
  let online = true;
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async (request) => {
      if (!online) throw new TypeError("offline");
      assert.equal(request.headers.get("if-none-match"), `"${revisionA}"`);
      return catalogReply(revisionB, { body: payload("Festival B") });
    },
  });
  assert.deepEqual(await (await dispatch(listeners)).json(), payload("Festival B"));
  assert.equal((await cache.match(CATALOG_URL)).headers.get("etag"), `"${revisionB}"`);
  online = false;
  assert.deepEqual(await (await dispatch(listeners)).json(), payload("Festival B"));
});

for (const outcome of [200, 304, "network failure"]) {
  test(`a delayed ${outcome} cannot return an older catalogue than a newer successful response`, async () => {
    const { cache, caches } = memoryCache();
    await seed(cache);
    const started = Promise.withResolvers();
    const delayedReply = Promise.withResolvers();
    let requests = 0;
    let online = true;
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async (request) => {
        if (!online) throw new TypeError("offline");
        assert.equal(request.headers.get("if-none-match"), `"${revisionA}"`);
        if (++requests === 1) {
          started.resolve();
          return delayedReply.promise;
        }
        return catalogReply(revisionB, { body: payload("Festival B") });
      },
    });

    const older = dispatch(listeners);
    await started.promise;
    assert.deepEqual(await (await dispatch(listeners)).json(), payload("Festival B"));
    if (outcome === "network failure") delayedReply.reject(new TypeError("offline"));
    else delayedReply.resolve(catalogReply(revisionA, { status: outcome }));
    const late = await older;
    assert.deepEqual(await late.json(), payload("Festival B"));
    assert.equal((await cache.match(CATALOG_URL)).headers.get("etag"), `"${revisionB}"`);
    online = false;
    assert.deepEqual(await (await dispatch(listeners)).json(), payload("Festival B"));
  });
}

test("304 without a cached body or with a mismatched revision retries unconditionally", async () => {
  for (const existing of [false, true]) {
    const { cache, caches } = memoryCache();
    if (existing) await seed(cache);
    const requests = [];
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async (request) => {
        requests.push(request);
        return requests.length === 1
          ? catalogReply(revisionB, { status: 304 })
          : catalogReply(revisionB);
      },
    });
    assert.deepEqual(await (await dispatch(listeners)).json(), payload());
    assert.equal(requests.length, 2);
    assert.equal(requests[1].headers.get("if-none-match"), null);
  }
});

test("repeated bodyless 304 becomes an uncacheable error, never JSON success", async () => {
  const { cache, caches } = memoryCache();
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async () => catalogReply(revisionA, { status: 304 }),
  });
  const response = await dispatch(listeners);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await cache.match(CATALOG_URL), undefined);
});

test("expired, malformed and private cached bodies cannot validate or fall back", async () => {
  const candidates = [
    [catalogReply(), Date.now() - 8 * 24 * 60 * 60 * 1000],
    [catalogReply(revisionA, { headers: { "Cache-Control": "private" } })],
    [catalogReply(revisionA, { body: { user: "private" } })],
    [catalogReply(revisionA, { body: { ...payload(), festivals: [null] } })],
    [new Response("not json", { headers: catalogReply().headers })],
  ];
  for (const [candidate, stamp] of candidates) {
    const { cache, caches } = memoryCache();
    await seed(cache, candidate, stamp);
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async (request) => {
        assert.equal(request.headers.get("if-none-match"), null);
        throw new TypeError("offline");
      },
    });
    await assert.rejects(dispatch(listeners), /offline/);
    assert.equal(await cache.match(CATALOG_URL), undefined);
  }
});

test("unsafe network responses are never saved and HTTP errors do not become stale success", async () => {
  for (const options of [
    { headers: { "Cache-Control": "private" } },
    { headers: { "Cache-Control": "no-store" } },
    { headers: { "Cache-Control": "max-age=0" } },
    { headers: { "Set-Cookie": "session=secret" } },
    { headers: { Vary: "Cookie" } },
    { headers: { Vary: "Authorization" } },
    { headers: { Vary: "*" } },
    { headers: { "Content-Type": "text/html" } },
    { headers: { ETag: `"${revisionB}"` } },
    { status: 401 },
    { status: 503 },
  ]) {
    const { cache, caches } = memoryCache();
    let online = true;
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async () => {
        if (!online) throw new TypeError("offline");
        return catalogReply(revisionA, options);
      },
    });
    assert.equal((await dispatch(listeners)).status, options.status || 502);
    assert.equal(await cache.match(CATALOG_URL), undefined);
    online = false;
    await assert.rejects(dispatch(listeners), /offline/);
  }
});

test("the saved catalogue accepts a set after midnight of the last night only", async () => {
  const night = {
    date: "2027-06-06",
    stage: "Main",
    start: "05:59",
    artist: "Example",
    timeZone: "Europe/Berlin",
    status: "scheduled",
  };
  for (const [row, status] of [
    [night, 200],
    [{ ...night, start: "06:00" }, 502],
    [{ ...night, date: "2027-06-04" }, 502],
  ]) {
    const [festival] = payload().festivals;
    const dates = { startDate: "2027-06-04", endDate: "2027-06-05" };
    const body = {
      ...payload(),
      timetableStatus: "published",
      festivals: [{ ...festival, ...dates, timetable: [row] }],
    };
    const { caches } = memoryCache();
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async () => catalogReply(revisionA, { body }),
    });
    assert.equal((await dispatch(listeners)).status, status, `${row.date} ${row.start}`);
  }
});

test("an invalid public-looking catalogue cannot replace or revalidate a good offline copy", async () => {
  const festival = { ...payload().festivals[0], startDate: "2027-06-04", endDate: "2027-06-05" };
  const invalid = [
    { ...payload(), festivals: [{ ...festival, endDate: "2027-06-03" }] },
    {
      ...payload(),
      timetableStatus: "published",
      festivals: [
        {
          ...festival,
          timetable: [
            {
              date: "2027-06-06",
              stage: "Main",
              start: "20:00",
              artist: "Example",
              timeZone: "Europe/Berlin",
              status: "scheduled",
            },
          ],
        },
      ],
    },
    {
      ...payload(),
      timetableStatus: "published",
      festivals: [
        {
          ...festival,
          timetable: [
            {
              date: "2027-06-04",
              stage: "Main",
              start: "20:00",
              artist: "Example",
              timeZone: "Europe/Not-A-Time-Zone",
              status: "scheduled",
            },
          ],
        },
      ],
    },
    { ...payload(), festivals: [festival, { ...festival, name: "Conflicting festival" }] },
    { ...payload(), dataVersion: "different-edition" },
    { ...payload(), editionYear: 2029 },
    { ...payload(), privateNote: "not part of the public projection" },
    { ...payload(), festivals: [{ ...payload().festivals[0], timetable: null }] },
    {
      ...payload(),
      festivals: [{ ...payload().festivals[0], timetable: [{ artist: "Incomplete" }] }],
    },
  ];
  for (const body of invalid) {
    const { cache, caches } = memoryCache();
    const stamp = Date.now() - 60_000;
    await seed(cache, catalogReply(), stamp);
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async () => catalogReply(revisionB, { body }),
    });
    const response = await dispatch(listeners);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const stored = await cache.match(CATALOG_URL);
    assert.equal(stored.headers.get("x-festival-radar-cached-at"), String(stamp));
    assert.deepEqual(await stored.json(), payload());
  }
});

test("the catalogue exception is exact and excludes auth headers, queries, other APIs and origins", async () => {
  const { listeners } = await loadWorker();
  for (const request of [
    new Request(CATALOG_URL, { headers: { Authorization: "Bearer private" } }),
    new Request(CATALOG_URL, { headers: { Cookie: "session=private" } }),
    new Request(`${CATALOG_URL}?account=private`),
    new Request(`${CATALOG_URL}/extra`),
    new Request("https://other.test/api/offline/catalog"),
    new Request("https://festivals.test/api/auth/me"),
    new Request(CATALOG_URL, { method: "POST" }),
  ])
    assert.equal(dispatch(listeners, request), undefined);
});

test("first network response survives Cache Storage open and write failures", async () => {
  for (const failure of ["open", "put"]) {
    const { cache, caches } = memoryCache();
    if (failure === "open")
      caches.open = async () => {
        throw new Error("storage unavailable");
      };
    else
      cache.put = async () => {
        throw new Error("quota");
      };
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async () => catalogReply(),
    });
    assert.deepEqual(await (await dispatch(listeners)).json(), payload());
  }
});

test("install succeeds without static snapshots when the DB catalogue is unavailable", async () => {
  for (const failure of ["network", "http"]) {
    const { cache, caches } = memoryCache();
    const fetchedPaths = [];
    const { listeners } = await loadWorker({
      cachesImpl: caches,
      fetchImpl: async (request) => {
        const path = new URL(
          request instanceof Request ? request.url : request,
          "https://festivals.test",
        ).pathname;
        fetchedPaths.push(path);
        if (path.startsWith("/offline/")) return new Response(null, { status: 404 });
        if (request instanceof Request) {
          assert.equal(request.credentials, "omit");
          if (failure === "network") throw new TypeError("DB unavailable");
          return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
        }
        return new Response("public shell");
      },
    });
    let installed;
    listeners.install({
      waitUntil: (promise) => {
        installed = promise;
      },
    });
    await installed;
    assert.deepEqual(
      fetchedPaths.sort(),
      [
        "/api/offline/catalog/",
        "/icons/icon-192.png",
        "/icons/icon-512.png",
        "/icons/icon-maskable-512.png",
        "/manifest.webmanifest",
        "/offline.html",
        "/offline-trips.mjs",
      ].sort(),
    );
    assert.equal(await cache.match("/offline/festivals-2027-v1.json"), undefined);
    assert.ok(await cache.match("/offline.html"));
    assert.equal(await cache.match(CATALOG_URL), undefined);
  }
});

test("the offline page opens from the device first, other pages and a missing copy use the network", async () => {
  const { cache, caches } = memoryCache();
  await cache.put("/offline.html", new Response("saved shell"));
  const requested = [];
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async (request) => {
      requested.push(new URL(request.url).pathname);
      return new Response("network page");
    },
  });
  const open = async (path) => {
    const url = `https://festivals.test${path}`;
    return (await dispatch(listeners, { method: "GET", url, mode: "navigate" })).text();
  };
  assert.equal(await open("/offline.html"), "saved shell");
  assert.deepEqual(requested, []);
  assert.equal(await open("/planner/"), "network page");
  await cache.delete("/offline.html");
  assert.equal(await open("/offline.html"), "network page");
  caches.open = () => Promise.reject(new Error("storage unavailable"));
  assert.equal(await open("/offline.html"), "network page");
  assert.deepEqual(requested, ["/planner/", "/offline.html", "/offline.html"]);
});

test("navigation fallback cannot read another cache's private response", async () => {
  const { cache, caches } = memoryCache();
  caches.match = async () => new Response("private account");
  await cache.put("/offline.html", new Response("public shell"));
  const { listeners } = await loadWorker({ cachesImpl: caches });
  const result = dispatch(listeners, {
    method: "GET",
    url: "https://festivals.test/festivals/a",
    mode: "navigate",
  });
  assert.equal(await (await result).text(), "public shell");
});

test("unsafe 304 metadata cannot renew a public cache entry", async () => {
  const { cache, caches } = memoryCache();
  const stamp = Date.now() - 60000;
  await seed(cache, catalogReply(), stamp);
  const requests = [];
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async (request) => {
      requests.push(request);
      return requests.length === 1
        ? catalogReply(revisionA, { status: 304, headers: { "Cache-Control": "private" } })
        : new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
    },
  });
  assert.equal((await dispatch(listeners)).status, 503);
  assert.equal(requests[1].headers.get("if-none-match"), null);
  assert.equal(
    Number((await cache.match(CATALOG_URL)).headers.get("x-festival-radar-cached-at")),
    stamp,
  );
});

test("canonical trailing-slash consumer shares the saved body with the bare endpoint", async () => {
  const { cache, caches } = memoryCache();
  await seed(cache);
  const { listeners } = await loadWorker({ cachesImpl: caches });
  assert.deepEqual(
    await (await dispatch(listeners, new Request(`${CATALOG_URL}/`))).json(),
    payload(),
  );
});

test("redirected catalogue responses are rejected even with public headers", async () => {
  const { cache, caches } = memoryCache();
  const response = catalogReply();
  Object.defineProperty(response, "redirected", { value: true });
  const { listeners } = await loadWorker({ cachesImpl: caches, fetchImpl: async () => response });
  assert.equal((await dispatch(listeners)).status, 502);
  assert.equal(await cache.match(CATALOG_URL), undefined);
});

test("valid empty catalogue replaces the old schedule, revalidates, then survives offline", async () => {
  const { cache, caches } = memoryCache();
  await seed(cache);
  const empty = { ...payload(), festivals: [] };
  let phase = "replace";
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async (request) => {
      if (phase === "offline") throw new TypeError("offline");
      if (phase === "replace") {
        assert.equal(request.headers.get("if-none-match"), `"${revisionA}"`);
        return catalogReply(revisionB, { body: empty });
      }
      assert.equal(request.headers.get("if-none-match"), `"${revisionB}"`);
      return catalogReply(revisionB, { status: 304 });
    },
  });
  assert.deepEqual(await (await dispatch(listeners)).json(), empty);
  assert.deepEqual(await (await cache.match(CATALOG_URL)).json(), empty);
  phase = "revalidate";
  assert.deepEqual(await (await dispatch(listeners)).json(), empty);
  phase = "offline";
  const offline = await dispatch(listeners);
  assert.equal(offline.headers.get("etag"), `"${revisionB}"`);
  assert.deepEqual(await offline.json(), empty);
});

test("public catalogue accepts a new season with a matching data version", async () => {
  const { cache, caches } = memoryCache();
  const body = { ...payload(), editionYear: 2029, dataVersion: "festivals-2029-v1" };
  const { listeners } = await loadWorker({
    cachesImpl: caches,
    fetchImpl: async () => catalogReply(revisionB, { body }),
  });
  assert.deepEqual(await (await dispatch(listeners)).json(), body);
  assert.deepEqual(await (await cache.match(CATALOG_URL)).json(), body);
});

test("a push always shows a notification, and a click opens only a page of this site", async () => {
  const shown = [];
  const opened = [];
  const windows = [];
  const { listeners } = await loadWorker({
    showNotification: async (title, options) => shown.push([title, options.body, options.tag]),
    clientsImpl: {
      matchAll: async () => windows,
      openWindow: async (url) => opened.push(url),
    },
  });
  const run = async (name, event) => {
    let done;
    listeners[name]({ ...event, waitUntil: (promise) => (done = promise) });
    await done;
  };
  await run("push", { data: { json: () => ({ id: "m1", title: "Festival", body: "Text" }) } });
  await run("push", { data: null });
  assert.deepEqual(shown, [
    ["Festival", "Text", "m1"],
    ["Loud Weekend", undefined, undefined],
  ]);

  const settings = "https://festivals.test/notifications/";
  const click = (url, action) =>
    run("notificationclick", { action, notification: { close() {}, data: { url, settings } } });
  const festival = "https://festivals.test/festivals/a/2027/";
  await click(festival);
  await click("https://elsewhere.test/");
  await click(undefined);
  await click(festival, "settings");
  const announcements = "https://festivals.test/announcements/";
  assert.deepEqual(opened, [festival, announcements, announcements, settings]);
  windows.push({ url: festival, focus: async () => opened.push("focus") });
  await click(festival);
  assert.equal(opened.at(-1), "focus");
});
