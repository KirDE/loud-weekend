import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "esbuild";
import { AdminRequestError } from "../lib/admin-request-error.ts";
import * as responses from "../lib/admin-responses.ts";

// Execute the actual handler. Only the session, the decision and Next's background hook are injected.
async function loadRoute(path, dependencies) {
  const source = await readFile(
    new URL(`../app/api/admin/${path}/route.ts`, import.meta.url),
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
  const { POST } = await loadRoute("changes/[id]", {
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

test("only an administrator can request playlists, for an explicit edition year", async () => {
  const requests = [];
  const administrator = { id: "synthetic-admin", email: "admin@example.test", role: "ADMIN" };
  let actor;
  let answer = { status: "queued", jobId: "synthetic-job" };
  const database = {};
  const { POST } = await loadRoute("playlists/[slug]", {
    "@/lib/admin-access": {
      currentAdmin: async (roles) => (roles.includes(actor?.role) ? actor : null),
    },
    "@/lib/admin-responses": responses,
    "@/lib/api": { error: (message, status) => Response.json({ error: message }, { status }) },
    "@/lib/catalog/playlist-refresh-request": {
      requestPlaylistRefresh: async (db, input) => {
        assert.equal(db, database);
        requests.push(input);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    "@/lib/database": { database },
    "@/lib/request-origin": { rejectUntrustedOrigin: () => null },
  });
  const post = (query) =>
    POST(new Request(`https://radar.example/api/admin/playlists/synthetic/${query}`), {
      params: Promise.resolve({ slug: "synthetic" }),
    });

  assert.equal((await post("?year=2027")).status, 403);
  actor = { ...administrator, role: "EDITOR" };
  assert.equal((await post("?year=2027")).status, 403);
  actor = administrator;
  assert.equal((await post("")).status, 400);
  assert.equal((await post("?year=1999")).status, 400);
  assert.deepEqual(requests, []);

  const queued = await post("?year=2027");
  assert.equal(queued.status, 201);
  assert.deepEqual(await queued.json(), answer);
  assert.deepEqual(requests, [{ festivalSlug: "synthetic", editionYear: 2027, actor }]);
  answer = { status: "waiting", jobId: "synthetic-job" };
  assert.equal((await post("?year=2027")).status, 200);
  answer = new AdminRequestError("not_found", "No current edition with announced artists");
  assert.equal((await post("?year=2027")).status, 404);
});
