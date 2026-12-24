import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { load } from "cheerio";
import "./support/seed-large-catalogue.mjs";

// Uncompressed HTML of the production build. docs/performance/catalogue-mobile.md explains the limits.
const budgets = {
  "/en/": 600_000,
  "/en/festivals/mobile-fest-1/": 50_000,
  "/en/festivals/mobile-fest-100/": 530_000,
  "/countries/de/": 290_000,
  "/months/07/": 290_000,
};
const origin = "http://127.0.0.1:3269";
let app;

test.before(async () => {
  app = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "3269"],
    { stdio: "inherit" },
  );
  for (let attempt = 0; attempt < 120 && app.exitCode === null; attempt++) {
    try {
      if ((await fetch(origin + "/en/about/", { signal: AbortSignal.timeout(1_000) })).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("The production build did not start");
});

test.after(async () => {
  if (app.exitCode !== null) return;
  app.kill("SIGTERM");
  await once(app, "exit");
});

for (const [path, limit] of Object.entries(budgets)) {
  test(`${path} stays within ${limit} bytes of HTML for a large catalogue`, async (t) => {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(30_000) });
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.ok(load(html)("main h1").length, "the page must show its content");
    const size = Buffer.byteLength(html);
    t.diagnostic(`${size} bytes`);
    assert.ok(size <= limit, `${path} sends ${size} bytes, the limit is ${limit}`);
  });
}
