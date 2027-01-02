import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { storedRows } from "./support/stored-rows.mjs";

// The real routes and the real store run. Only the session and the database are replaced.
const origin = "https://radar.example";
const editor = { id: "editor", email: "editor@example.test" };
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "@/lib/admin-access") return nextResolve(specifier, context);
    const source = `export const currentAdmin = async () => (${JSON.stringify(editor)})`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});

const draft = { createdById: editor.id, resourceKind: "ARTIST", baseRevision: 0 };
const pending = { status: "PENDING" };
const drafts = {
  open: { ...draft, resourceKey: "known", queuedChanges: [pending] },
  stale: { ...draft, resourceKey: "revised", queuedChanges: [pending] },
  decided: { ...draft, resourceKey: "known", queuedChanges: [{ status: "APPROVED" }] },
  foreign: { ...draft, resourceKey: "known", createdById: "colleague", queuedChanges: [] },
};
const artist = { id: "artist", name: "Known Artist", aliases: [], links: [] };
const rowOf = (row) => (row ? [row] : []);
const models = {
  AdminDraft: {
    rows: ({ id }) => rowOf(drafts[id]),
    create: async (row) => ({ id: "new", ...row }),
  },
  AdminChange: {
    rows: ({ id, status }) => rowOf(id === "decided" && !status && { status: "APPROVED" }),
    deleteAll: async () => [],
  },
  AdminResourceState: ({ resourceKey }) => rowOf(resourceKey === "revised" && { revision: 3 }),
  Artist: ({ slug }) => rowOf(slug === "known" && artist),
  FestivalSubmission: [{ id: "submission", status: "APPROVED" }],
};
const database = storedRows(models);
// The decision about a change still opens its transaction with version 7 (#1524).
const version7 = { $transaction: (run) => run(version7) };
globalThis.prisma = version7;
globalThis.prisma8 = database;
const { bridges } = await import("../lib/transaction-bridge.ts");
bridges.set(version7, Promise.resolve(database));

const routes = {
  save: ["route.ts", "POST"],
  update: ["drafts/[id]/route.ts", "PATCH"],
  remove: ["drafts/[id]/route.ts", "DELETE"],
  change: ["changes/[id]/route.ts", "POST"],
  submission: ["submissions/[reference]/route.ts", "POST"],
  log: ["parser-runs/[id]/log/route.ts", "GET"],
};

async function send(route, body, id = "open") {
  const [file, method] = routes[route];
  const handlers = await import(`../app/api/admin/${file}`);
  const response = await handlers[method](
    new Request(`${origin}/api/admin/`, {
      method,
      headers: { origin, "content-type": "application/json" },
      ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ id, reference: id }) },
  );
  return { status: response.status, body: await response.json() };
}

test.before(() => {
  process.env.APP_URL = origin;
});

const input = { resourceKind: "artist", resourceKey: "known", baseRevision: 0 };
const approve = { decision: "approve" };
const name = { canonicalName: "Changed Name" };
const refusals = [
  ["malformed JSON", 400, "invalid_json", ["save", "{"], ["update", "{"], ["change", "{"]],
  ["a malformed submission decision", 400, "invalid_json", ["submission", "{"]],
  ["an empty request", 422, "invalid_values", ["save", {}], ["save", "null"], ["update", "null"]],
  ["an unknown decision", 422, "invalid_values", ["change", "null"], ["submission", "null"]],
  ["an unclear mark", 422, "invalid_values", ["change", { ...approve, correction: "yes" }]],
  ["a draft without fields", 422, "invalid_values", ["save", { ...input, values: {} }]],
  ["an unsupported field", 422, "invalid_values", ["save", { ...input, values: { x: 1 } }]],
  [
    "invalid artist evidence",
    422,
    "invalid_values",
    ["save", { ...input, values: { biography: { text: "" } } }],
    ["save", { ...input, values: { socialProfile: "profile" } }],
    ["update", { values: { officialUrl: "http://artist.example.test/" } }],
  ],
  [
    "a missing draft or run",
    404,
    "not_found",
    ["update", { values: name }, "missing"],
    ["update", { values: name }, "foreign"],
    ["remove", undefined, "missing"],
    ["log", undefined, "missing"],
  ],
  [
    "an old revision",
    409,
    "revision_conflict",
    ["save", { ...input, resourceKey: "revised", values: name }],
    ["update", { values: name }, "stale"],
  ],
  [
    "a decided draft, change or submission",
    409,
    "already_decided",
    ["update", { values: name }, "decided"],
    ["remove", undefined, "decided"],
    ["change", approve, "decided"],
    ["submission", approve],
  ],
];
for (const [label, status, code, ...requests] of refusals)
  test(`${label} returns ${status} without a log entry`, async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    for (const request of requests) {
      const answer = await send(...request);
      assert.equal(answer.status, status, JSON.stringify([request, answer.body]));
      assert.equal(answer.body.code, code);
      assert.equal(typeof answer.body.error, "string");
    }
    assert.equal(logged.mock.callCount(), 0);
  });

const everyRoute = [
  ["save", { ...input, values: name }],
  ["update", { values: name }],
  ["remove"],
  ["change", approve],
  ["submission", approve],
  ["log"],
];

function failDatabase(t, cause) {
  const fail = async () => {
    throw cause;
  };
  t.mock.method(database, "transaction", fail);
  t.mock.method(version7, "$transaction", fail);
  t.mock.method(models.AdminChange, "rows", fail);
  models.AdminParserRun = fail;
  t.after(() => delete models.AdminParserRun);
}

test("an unexpected error returns a general 500 and is logged once without its message", async (t) => {
  const secret = "postgresql://radar:secret@db.example.test/radar";
  const message = `Invalid invocation in /srv/app/lib/admin-store.ts:1\n${secret}\n${editor.email}`;
  failDatabase(
    t,
    new Prisma.PrismaClientKnownRequestError(message, { code: "P1001", clientVersion: "fixture" }),
  );
  for (const request of everyRoute) {
    const logged = t.mock.method(console, "error", () => {});
    const { status, body } = await send(...request);
    assert.equal(status, 500, JSON.stringify(request));
    assert.deepEqual(body, { error: "The request failed", code: "internal_error" });
    assert.equal(logged.mock.callCount(), 1);
    const [event, detail] = logged.mock.calls[0].arguments;
    assert.equal(event, "admin_request_failed");
    assert.equal(detail.reason, "PrismaClientKnownRequestError");
    assert.equal(detail.code, "P1001");
    assert.match(detail.stack, /admin-error-codes/);
    assert.doesNotMatch(JSON.stringify(detail), /secret|editor@example|Invalid invocation/);
    logged.mock.restore();
  }
});

test("a transaction that lost against another editor is a conflict", async (t) => {
  const commit = Object.assign(new Error("TransactionWriteConflict"), {
    name: "DriverAdapterError",
    cause: { originalCode: "40001" },
  });
  const query = new Prisma.PrismaClientKnownRequestError("write conflict", {
    code: "P2034",
    clientVersion: "fixture",
  });
  for (const cause of [commit, query])
    await t.test(cause.name, async (t) => {
      const logged = t.mock.method(console, "error", () => {});
      failDatabase(t, cause);
      for (const request of everyRoute) {
        const { status, body } = await send(...request);
        assert.deepEqual([status, body.code], [409, "concurrent_change"], JSON.stringify(request));
      }
      assert.equal(logged.mock.callCount(), 0);
    });
});
