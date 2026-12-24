import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "esbuild";
import { AdminRequestError } from "../lib/admin-request-error.ts";
import * as responses from "../lib/admin-responses.ts";

// Execute the actual handler. Only the session, the decision and Next's background hook are injected.
async function loadRoute(dependencies) {
  const source = await readFile(
    new URL("../app/api/admin/changes/[id]/route.ts", import.meta.url),
    "utf8",
  );
  const { code } = await transform(source, { loader: "ts", format: "cjs", target: "es2022" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => {
      if (!Object.hasOwn(dependencies, id)) throw new Error(`Unexpected route dependency: ${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
  );
  return module.exports;
}

test("approving a line-up change leaves the queued playlist job to the provider timers", async (t) => {
  const environment = { APP_URL: "https://radar.example", INTERNAL_API_SECRET: "synthetic-secret" };
  const previous = Object.fromEntries(
    Object.keys(environment).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(String(url));
    throw new TypeError("fetch failed");
  });
  const logged = t.mock.method(console, "error", () => {});
  const background = [];
  const decided = {
    id: "synthetic-change",
    resourceKey: "synthetic-festival",
    status: "APPROVED",
    playlistRefreshRequested: true,
  };
  const { POST } = await loadRoute({
    "next/server": { NextResponse: Response, after: (callback) => background.push(callback) },
    "@/lib/admin-access": { currentAdmin: async () => ({ id: "synthetic-admin" }) },
    "@/lib/admin-request-error": { AdminRequestError },
    "@/lib/admin-responses": responses,
    "@/lib/admin-store": { decideChange: async () => ({ decided }) },
    "@/lib/api": { error: (message, status) => Response.json({ error: message }, { status }) },
    "@/lib/request-origin": { rejectUntrustedOrigin: () => null },
  });

  const response = await POST(
    new Request("https://radar.example/api/admin/changes/synthetic-change/", {
      method: "POST",
      body: JSON.stringify({ decision: "approve" }),
    }),
    { params: Promise.resolve({ id: "synthetic-change" }) },
  );
  for (const callback of background) await callback();

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), decided);
  assert.deepEqual(requests, []);
  assert.equal(logged.mock.callCount(), 0);
});
