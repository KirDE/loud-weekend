import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

// The installed worker serves these files until its own version changes. After a change to one of them,
// raise VERSION in public/sw.js and ?shell= in public/offline.html, then record the new pair here.
const released = {
  version: "14",
  digest: "44688b61cc2c7f98af14808a53b65d1bd74f569f65cab4465cb75ed179bfcf12",
};

const publicFile = (path) => readFile(new URL(`../public${path}`, import.meta.url), "latin1");

async function installWorker() {
  const paths = [];
  const listeners = {};
  let cacheName;
  vm.runInNewContext(await publicFile("/sw.js"), {
    URL,
    Headers,
    Request,
    Response,
    AbortSignal,
    caches: {
      open: async (name) => {
        cacheName = name;
        return { put: async () => {}, match: async () => undefined };
      },
    },
    fetch: async (request) => {
      if (typeof request !== "string") throw new TypeError("offline");
      paths.push(request);
      return new Response("installed file");
    },
    self: {
      location: { origin: "https://festivals.test" },
      addEventListener: (name, listener) => (listeners[name] = listener),
      skipWaiting: async () => {},
    },
  });
  let installed;
  listeners.install({ waitUntil: (work) => (installed = work) });
  await installed;
  return { version: cacheName.match(/-v(\d+)$/)[1], paths };
}

test("a changed offline file needs a new worker version", async () => {
  const { version, paths } = await installWorker();
  assert.ok(paths.includes("/offline.html") && paths.includes("/offline-trips.mjs"));
  const digest = createHash("sha256");
  // The application generates the manifest, so it has no file to compare.
  for (const path of paths.filter((value) => value !== "/manifest.webmanifest").sort())
    digest.update(`${path}\n${(await publicFile(path)).replaceAll("\r\n", "\n")}\n`);
  assert.deepEqual({ version, digest: digest.digest("hex") }, released);
});

test("the offline page asks for the module of its own worker version", async () => {
  const { version } = await installWorker();
  const page = await publicFile("/offline.html");
  assert.equal(page.match(/offline-trips\.mjs\?shell=(\d+)/)?.[1], version);
});
