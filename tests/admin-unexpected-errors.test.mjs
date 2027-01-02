import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { storeEditionLifecycle, storeTicketOffers } from "./support/stored-proposals.ts";
import { storedRows } from "./support/stored-rows.mjs";

// The real routes and stores run. Only the session, the database and the source check are replaced.
const origin = "https://radar.example";
const admin = { id: "admin", email: "admin@example.test", role: "ADMIN" };
const festival = { slug: "fixture-festival", officialUrl: "https://festival.example.test/" };
const edition = { id: "edition", year: 2031, recordState: "CURRENT", festival };
const secret = "postgresql://radar:secret@db.example.test/radar";
const databaseError = new Prisma.PrismaClientKnownRequestError(`Invalid invocation\n${secret}`, {
  code: "P1001",
  clientVersion: "fixture",
});
const fail = async () => {
  throw databaseError;
};
const catalog = { festivals: [{ slug: festival.slug, editionYear: edition.year }] };
globalThis.testSourceCheck = fail;
const replaced = {
  "@/lib/admin-access": `export const currentAdmin = async () => (${JSON.stringify(admin)})`,
};
const replacedInStore = {
  "@/lib/catalog/repository": `export const readCatalog = async () => (${JSON.stringify(catalog)})`,
  "@/lib/ingestion/lease":
    'export const claimRefreshRecipeLease = async () => ({ pin: { attemptId: "attempt" } })',
  "@/lib/ingestion/recipes/due-worker":
    "export const executeDueRecipe = () => globalThis.testSourceCheck()",
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const inStore = context.parentURL?.includes("/lib/admin-store.ts");
    const source = replaced[specifier] ?? (inStore ? replacedInStore[specifier] : undefined);
    if (source === undefined) return nextResolve(specifier, context);
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});

const database = {};
globalThis.prisma = database;
const models = {};
globalThis.prisma8 = storedRows(models);
test.before(() => {
  process.env.APP_URL = origin;
  process.env.ADMIN_EMAILS = admin.email;
});

async function send(path, id, body) {
  const method = path.includes("editions") ? "GET" : "POST";
  const handlers = await import(`../app/api/admin/${path}/route.ts`);
  const response = await handlers[method](
    new Request(`${origin}/api/admin/`, {
      method,
      headers: { origin, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ id, slug: id }) },
  );
  return { status: response.status, headers: response.headers, body: await response.json() };
}

function assertLogged(logged, operation, cause = databaseError) {
  assert.equal(logged.mock.callCount(), 1, operation);
  const [event, detail] = logged.mock.calls[0].arguments;
  assert.equal(event, "admin_request_failed");
  assert.deepEqual(
    [detail.operation, detail.reason, detail.code],
    [operation, cause.name, cause.code],
  );
  assert.doesNotMatch(JSON.stringify(detail), /secret|Invalid invocation|proof/);
}

const wrongHash = "0".repeat(64);
const proposals = [
  {
    path: "edition-lifecycle",
    operation: "lifecycle",
    store: storeEditionLifecycle,
    snapshots: "editionLifecycleProposalSnapshot",
    decisions: "editionLifecycleReviewDecision",
  },
  {
    path: "ticket-offers",
    operation: "ticket-offers",
    store: storeTicketOffers,
    snapshots: "ticketOfferProposalSnapshot",
    decisions: "ticketOfferReviewDecision",
  },
];

for (const { path, operation, store, snapshots, decisions } of proposals) {
  const read = () => send(`${path}/editions/[id]`, edition.id);
  const decide = (expectedContentHash) =>
    send(`${path}/snapshots/[id]`, "snapshot", { decision: "approve", expectedContentHash });

  async function prepare({ observedAt = new Date(), reviewer = admin, decision, latest } = {}) {
    const create = async ({ data }) => data;
    const stored = await store(
      { festivalEdition: { findUniqueOrThrow: async () => edition }, [snapshots]: { create } },
      { editionId: edition.id, observedAt: observedAt.toISOString() },
    );
    const row = { id: "snapshot", ...stored, observedAt, edition };
    Object.assign(database, {
      $transaction: (run) => run(database),
      $queryRaw: async () => [],
      user: { findUnique: async () => reviewer },
      [snapshots]: {
        findFirst: async () => row,
        findUniqueOrThrow: async () => row,
        findFirstOrThrow: async () => latest ?? row,
      },
      [decisions]: { findUnique: async () => decision?.(row) ?? null },
    });
    return row;
  }

  const rejectedByColleague = ({ id, contentHash, sourceUrl, observedAt, editionId }) => ({
    snapshotId: id,
    contentHash,
    decision: "reject",
    actorId: "colleague",
    audit: {
      actorId: "colleague",
      actorLabel: "colleague",
      action: "EDITION_LIFECYCLE_REJECTED",
      resourceKind: "FESTIVAL",
      resourceKey: festival.slug,
      target: id,
      evidence: { contentHash, sourceUrl, observedAt: observedAt.toISOString(), editionId },
    },
  });
  for (const [label, code, state, hash] of [
    ["a superseded proposal", "revision_conflict", { latest: { id: "newer" } }],
    ["an expired proposal", "revision_conflict", { observedAt: new Date(Date.now() - 90_000_000) }],
    ["an old revision", "revision_conflict", {}, wrongHash],
    ["a decided proposal", "already_decided", { decision: rejectedByColleague }],
    ["a lost reviewer right", "concurrent_change", { reviewer: { ...admin, role: "USER" } }],
  ])
    test(`${path}: ${label} stays a conflict without a log entry`, async (t) => {
      const logged = t.mock.method(console, "error", () => {});
      const { contentHash } = await prepare(state);
      const { status, body } = await decide(hash ?? contentHash);
      assert.deepEqual([status, body.code], [409, code]);
      assert.doesNotMatch(body.error, /colleague|[a-f0-9]{64}/);
      assert.equal(logged.mock.callCount(), 0);
    });

  test(`${path}: a database error and a damaged proof are logged once as server errors`, async (t) => {
    for (const [action, request] of [
      ["read", read],
      ["decide", () => decide(wrongHash)],
    ])
      for (const [damage, cause] of [
        [() => Object.assign(database, { $transaction: fail, [snapshots]: { findFirst: fail } })],
        [(row) => (row.sourceUrl = "https://foreign.example.test/"), new Error()],
      ]) {
        const logged = t.mock.method(console, "error", () => {});
        damage(await prepare());
        const { status, headers, body } = await request();
        assert.equal(status, 500, action);
        assert.deepEqual(body, { error: "The request failed", code: "internal_error" });
        assert.equal(headers.get("cache-control"), "private, no-store");
        assertLogged(logged, `${operation}.${action}`, cause);
        logged.mock.restore();
      }
  });
}

test("a refresh that fails unexpectedly keeps its answer and is logged once", async (t) => {
  const refresh = () => send("refresh/[slug]", festival.slug);
  const source = { id: "source", recipeActivation: { revision: 1, generation: 1 } };
  Object.assign(database, {
    $transaction: (run) => run(database),
    $queryRaw: async () => [{ id: admin.id }],
    operationalState: { findUnique: async () => null },
    adminParserRun: { create: async () => ({ id: "run", startedAt: new Date() }) },
    adminAuditEntry: { create() {} },
  });
  Object.assign(models, {
    FestivalEdition: [edition],
    FestivalSource: [source],
    AdminParserRun: { updateAll: async () => [] },
  });
  const logged = t.mock.method(console, "error", () => {});

  const failedSource = await refresh();
  assert.equal(failedSource.status, 502);
  assert.match(failedSource.body.error, /See parser runs for details/);
  assertLogged(logged, "festival.refresh-source");

  logged.mock.resetCalls();
  models.FestivalSource = fail;
  const failedRequest = await refresh();
  assert.deepEqual(
    [failedRequest.status, failedRequest.body],
    [502, { error: "Festival source refresh failed." }],
  );
  assertLogged(logged, "festival.refresh");

  logged.mock.resetCalls();
  models.FestivalEdition = [];
  assert.equal((await refresh()).status, 404);
  assert.equal(logged.mock.callCount(), 0);
});

test("a failed recipe operation is logged by its name only", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  database.festivalSource = { findUnique: fail };
  const { status, body } = await send("importer-recipes", undefined, {
    operation: "selection",
    sourceId: "private-source",
  });
  assert.deepEqual([status, body], [500, { error: "Recipe operation failed." }]);
  assertLogged(logged, "recipe.selection");
  assert.doesNotMatch(JSON.stringify(logged.mock.calls[0].arguments), /private-source/);
});
