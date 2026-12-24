import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { projectOfflineCatalog, serveOfflineCatalog } from "../lib/catalog/offline.ts";
import { offlinePageCopy, showOfflineCatalog } from "../public/offline-trips.mjs";

const CATALOG_URL = "https://festivals.test/api/offline/catalog/";
const STAMP = "x-festival-radar-cached-at";
const edition = (name) => ({
  festival: { slug: "sample", name },
  startDate: new Date("2027-06-04"),
  endDate: new Date("2027-06-05"),
  timetable: [],
});

// The real route behind a compressing proxy: 200 gets a weak ETag, a bodyless 304 keeps the strong one.
async function production(request, rows = [edition("Sample Festival")], year = 2027) {
  const reply = await serveOfflineCatalog(request, async () => projectOfflineCatalog(rows, year));
  const headers = new Headers(reply.headers);
  if (reply.status === 200) {
    headers.set("etag", `W/${headers.get("etag")}`);
    headers.set("content-encoding", "br");
  }
  return new Response(reply.body, { status: reply.status, headers });
}

async function device() {
  const entries = new Map();
  const keyOf = (key) => new URL(key.url ?? key, CATALOG_URL).pathname.replace(/\/$/, "");
  const cache = {
    put: async (key, response) => void entries.set(keyOf(key), response.clone()),
    match: async (key) => entries.get(keyOf(key))?.clone(),
    delete: async (key) => entries.delete(keyOf(key)),
    keys: async () => [...entries.keys()],
  };
  const listeners = {};
  // Two steps never share a millisecond here, so the worker can always tell which came first.
  let now = 0;
  class StrictDate extends Date {
    static now() {
      now = Math.max(now + 1, super.now());
      return now;
    }
  }
  // Tests decide when a time limit passes: state.expire() ends the one that is running.
  const state = { network: production, requests: [], background: [], expire: undefined };
  vm.runInNewContext(await readFile(new URL("../public/sw.js", import.meta.url), "utf8"), {
    URL,
    Headers,
    Request,
    Response,
    AbortSignal,
    Date: StrictDate,
    setTimeout: (callback) => void (state.expire = callback),
    clearTimeout: () => void (state.expire = undefined),
    caches: { open: async () => cache },
    fetch: async (request) => {
      state.requests.push(request);
      return state.network(request);
    },
    self: {
      location: { origin: "https://festivals.test" },
      addEventListener: (name, listener) => (listeners[name] = listener),
    },
  });
  const load = () => {
    let response;
    listeners.fetch({
      request: new Request(CATALOG_URL),
      respondWith: (value) => (response = value),
      waitUntil: (work) => void state.background.push(work),
    });
    return response;
  };
  return { state, load, saved: () => cache.match("/api/offline/catalog"), cache };
}

function element(tag) {
  const attributes = new Map();
  return {
    tag,
    textContent: "",
    hidden: false,
    children: [],
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    after(sibling) {
      this.next = sibling;
    },
    addEventListener(name, listener) {
      this[name] = listener;
    },
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => void attributes.set(name, value),
    removeAttribute: (name) => void attributes.delete(name),
  };
}

async function openPage(load, language = "en") {
  const nodes = { "catalog-status": element("p"), catalog: element("section") };
  const document = {
    getElementById: (id) => nodes[id],
    createElement: element,
    createDocumentFragment: () => element("fragment"),
  };
  await showOfflineCatalog(document, load, "/", language);
  const status = nodes["catalog-status"];
  return {
    status,
    retry: status.next,
    festival: () => nodes.catalog.children[0]?.children[0]?.textContent,
  };
}

const failures = {
  "network failure": () => Promise.reject(new TypeError("offline")),
  "HTTP 503": async () => new Response(null, { status: 503 }),
  "upstream HTTP 502": async () => new Response("Bad gateway", { status: 502 }),
  "unusable 200": async () => new Response("<h1>Maintenance</h1>", { status: 200 }),
};
const statusOf = { "network failure": 200, "HTTP 503": 503, "unusable 200": 502 };

test("a catalogue compressed by the production proxy is saved, revalidated and reopened offline", async () => {
  const { state, load, saved, cache } = await device();
  const first = await load();
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.festivals[0].name, "Sample Festival");
  const copy = await saved();
  assert.match(copy.headers.get("etag"), /^W\/"[a-f0-9]{64}"$/);

  const headers = new Headers(copy.headers);
  headers.set(STAMP, String(Date.now() - 60_000));
  await cache.put("/api/offline/catalog", new Response(await copy.text(), { headers }));
  const revalidated = await load();
  assert.equal(state.requests.length, 2, "The strong tag of a 304 confirms the weak saved one");
  assert.equal(state.requests[1].headers.get("if-none-match"), copy.headers.get("etag"));
  assert.equal(revalidated.status, 200);
  assert.deepEqual(await revalidated.json(), body);
  assert.ok(Number((await saved()).headers.get(STAMP)) > Date.now() - 30_000);

  state.network = (request) => production(request, [edition("Renamed Festival")]);
  assert.equal((await (await load()).json()).festivals[0].name, "Renamed Festival");
  state.network = failures["network failure"];
  assert.equal((await openPage(load)).festival(), "Renamed Festival");
});

test("the installed worker saves current editions of two years in one catalogue", async () => {
  const { state, load } = await device();
  const next = {
    festival: { slug: "next", name: "Next Festival" },
    startDate: new Date("2028-06-02"),
    endDate: new Date("2028-06-04"),
    timetable: [],
  };
  state.network = (request) => production(request, [next, edition("Sample Festival")], 2028);
  assert.equal((await load()).status, 200);
  state.network = failures["network failure"];
  const { festivals } = await (await load()).json();
  assert.deepEqual(
    festivals.map(({ name, startDate }) => [name, startDate]),
    [
      ["Next Festival", "2028-06-02"],
      ["Sample Festival", "2027-06-04"],
    ],
  );
});

test("a weak ETag of another revision still cannot fill the catalogue cache", async () => {
  const { state, load, saved } = await device();
  state.network = async (request) => {
    const reply = await production(request);
    const headers = new Headers(reply.headers);
    headers.set("etag", `W/"${"b".repeat(64)}"`);
    return new Response(reply.body, { headers });
  };
  assert.equal((await load()).status, 502);
  assert.equal(await saved(), undefined);
});

for (const [name, fail] of Object.entries(failures)) {
  test(`${name} keeps the saved catalogue, shows it as outdated and offers a retry`, async () => {
    for (const language of ["en", "de", "ru"]) {
      const { state, load, saved } = await device();
      await load();
      const before = await saved();
      state.network = fail;
      assert.equal((await load()).status, statusOf[name] ?? 502);
      const page = await openPage(load, language);
      assert.equal(page.festival(), "Sample Festival");
      const checked = new Intl.DateTimeFormat(language, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(Number(before.headers.get(STAMP)));
      assert.equal(page.status.textContent, `${offlinePageCopy[language].stale} ${checked}`);
      assert.equal(page.retry.hidden, false);
      assert.equal(page.retry.textContent, offlinePageCopy[language].retry);
      const after = await saved();
      assert.equal(after.headers.get(STAMP), before.headers.get(STAMP));
      assert.equal(await after.text(), await before.text());

      state.network = production;
      await page.retry.click();
      assert.equal(page.status.textContent, offlinePageCopy[language].available);
      assert.equal(page.retry.hidden, true);
    }
  });
}

test("a failed online load differs from a first offline visit, and a retry recovers from both", async (t) => {
  t.after(() => delete navigator.onLine);
  for (const language of ["en", "de", "ru"]) {
    const copy = offlinePageCopy[language];
    assert.notEqual(copy.failed, copy.unavailable);
    for (const [name, fail] of Object.entries(failures)) {
      for (const onLine of name === "network failure" ? [true, false] : [true]) {
        Object.defineProperty(navigator, "onLine", { configurable: true, value: onLine });
        const { state, load, saved } = await device();
        state.network = fail;
        const page = await openPage(load, language);
        assert.equal(page.status.textContent, onLine ? copy.failed : copy.unavailable);
        assert.equal(page.festival(), undefined);
        assert.equal(page.retry.hidden, false);
        assert.equal(await saved(), undefined);

        state.network = production;
        const retried = page.retry.click();
        assert.equal(page.status.textContent, copy.loading);
        await retried;
        assert.equal(page.festival(), "Sample Festival");
        assert.equal(page.status.textContent, copy.available);
        assert.ok(await saved());
      }
    }
  }
});

test("an outdated empty schedule says so, and a retry without a copy clears the old list", async () => {
  const { state, load, cache } = await device();
  const copy = offlinePageCopy.en;
  state.network = (request) => production(request, []);
  await load();
  state.network = failures["HTTP 503"];
  const empty = await openPage(load);
  assert.ok(empty.status.textContent.startsWith(`${copy.empty} ${copy.stale} `));

  state.network = production;
  await load();
  state.network = failures["HTTP 503"];
  const page = await openPage(load);
  assert.equal(page.festival(), "Sample Festival");
  await cache.delete("/api/offline/catalog");
  await page.retry.click();
  assert.equal(page.festival(), undefined);
  assert.equal(page.status.textContent, copy.failed);
});

test("a late failed request returns the newer saved catalogue without calling it outdated", async () => {
  const { state, load } = await device();
  await load();
  const held = Promise.withResolvers();
  state.network = () => held.promise;
  const late = load();
  while (state.requests.length < 2) await new Promise(setImmediate);
  state.network = (request) => production(request, [edition("Newer Festival")]);
  await load();
  held.resolve(new Response(null, { status: 503 }));
  const response = await late;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-catalog-stale"), null);
  assert.equal((await response.json()).festivals[0].name, "Newer Festival");
});

const turn = () => new Promise(setImmediate);

test("a stalled refresh shows the saved catalogue at the limit and saves a slow answer later", async () => {
  const { state, load, saved } = await device();
  await load();
  const held = Promise.withResolvers();
  state.network = () => held.promise;
  const opened = openPage(load);
  while (state.requests.length < 2) await turn();
  state.expire();
  const page = await opened;
  assert.equal(page.festival(), "Sample Festival");
  assert.ok(page.status.textContent.startsWith(offlinePageCopy.en.stale));
  assert.equal(page.retry.hidden, false);

  // The slow answer arrives while a retry gets none: the page shows it as current.
  state.network = () => new Promise(() => {});
  const retried = page.retry.click();
  while (state.requests.length < 3) await turn();
  held.resolve(await production(state.requests[1], [edition("Late Festival")]));
  await state.background[0];
  assert.equal((await (await saved()).json()).festivals[0].name, "Late Festival");
  state.expire();
  await retried;
  assert.equal(page.festival(), "Late Festival");
  assert.equal(page.status.textContent, offlinePageCopy.en.available);
});

test("without a saved copy a slow connection still delivers and saves the catalogue", async () => {
  const { state, load, saved } = await device();
  const held = Promise.withResolvers();
  state.network = () => held.promise;
  const opened = openPage(load);
  while (!state.requests.length) await turn();
  state.expire?.();
  held.resolve(await production(state.requests[0]));
  const page = await opened;
  assert.equal(page.festival(), "Sample Festival");
  assert.equal(page.status.textContent, offlinePageCopy.en.available);
  assert.ok(await saved());
});

test("a catalogue that the browser did not store is shown without calling it saved", async () => {
  for (const language of ["en", "de", "ru"]) {
    const copy = offlinePageCopy[language];
    const { load, cache } = await device();
    cache.put = () => Promise.reject(new DOMException("Full", "QuotaExceededError"));
    // Without a service worker the page talks to the server itself.
    for (const network of [load, () => production(new Request(CATALOG_URL))]) {
      const page = await openPage(network, language);
      assert.equal(page.festival(), "Sample Festival");
      assert.equal(page.status.textContent, copy.unsaved);
      assert.equal(page.retry.hidden, true);
    }
  }
});
