import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GET, POST } from "../app/api/ingestion/agent/route.ts";
import { GET as receiverHealth } from "../app/api/health/import-receiver/route.ts";
import { db } from "./support/db.ts";
import { importReceiverVersion } from "../lib/ingestion/import-event-transport.mjs";
import { drainImportEvents } from "../lib/ingestion/import-events.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { databaseOf } from "./support/prisma-client.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const endpoint = "https://example.test/api/ingestion/agent/";
test.after(() => db.$disconnect());

function useAgentSecret(t: TestContext) {
  const secret = "synthetic-import-agent-secret".repeat(3);
  const previous = process.env.IMPORT_AGENT_SECRET;
  process.env.IMPORT_AGENT_SECRET = secret;
  t.after(() => {
    if (previous === undefined) delete process.env.IMPORT_AGENT_SECRET;
    else process.env.IMPORT_AGENT_SECRET = previous;
  });
  return { authorization: `Bearer ${secret}` };
}

test("queued notices of the retired importer settle without a delivery", async () => {
  const notBefore = new Date(0).toISOString();
  const notices = [
    { kind: "source", sourceId: "former-source", attemptId: "former-attempt" },
    { kind: "repair", repairId: "a".repeat(64) },
  ];
  const keys = notices.map(() => `import-event-${randomUUID()}`);
  await db.operationalState.createMany({
    data: notices.map((notice, index) => ({
      key: keys[index],
      payload: { ...notice, status: "pending", notBefore },
      updatedAt: new Date(index),
    })),
  });
  const send = () => Promise.reject(new Error("must not send"));
  // Other suites leave due events in this database. Drain only these rows, ahead of them.
  assert.deepEqual(await drainImportEvents(databaseOf(db), send, notices.length), {
    delivered: 0,
    failed: 0,
    settled: { retired: notices.length },
  });
  const rows = await db.operationalState.findMany({
    where: { key: { in: keys } },
    orderBy: { updatedAt: "asc" },
  });
  for (const { payload, leaseOwner } of rows) {
    assert.equal((payload as { status: string }).status, "done");
    assert.equal((payload as { reason: string }).reason, "retired");
    assert.equal(leaseOwner, null);
  }
  assert.equal(rows.length, notices.length, "history stays readable");
});

const recipeNotice = () => ({
  kind: "recipe",
  sourceId: "fixture-source",
  attemptId: randomUUID(),
  notice: "review",
  profile: "lineup",
  candidateId: "fixture-candidate",
  completedAt: new Date(0).toISOString(),
});
const exactNotice = () => ({
  ...recipeNotice(),
  editionId: "fixture-edition",
  captureId: randomUUID(),
  generation: 1,
  manifestSha256: "0".repeat(64),
});

/** Queue due rows ahead of everything that other suites left in this database. */
async function queueFirst(t: TestContext, notices: Array<{ prefix: string; payload: object }>) {
  const keys = notices.map(({ prefix }) => prefix + randomUUID());
  t.after(() => db.operationalState.deleteMany({ where: { key: { in: keys } } }));
  const notBefore = new Date(0).toISOString();
  await db.operationalState.createMany({
    data: notices.map(({ payload }, index) => ({
      key: keys[index],
      payload: { ...payload, status: "pending", notBefore },
      updatedAt: new Date(index),
    })),
  });
  const read = async (index: number) => {
    const row = await db.operationalState.findUniqueOrThrow({ where: { key: keys[index] } });
    assert.equal(row.leaseOwner, null);
    return row.payload as { status: string; notBefore: string; reason?: string };
  };
  return { keys, read };
}

test("events that this release cannot read stay pending, and other drops keep a reason", async (t) => {
  const missing = recipeNotice();
  const events = [
    { prefix: "import-event-", payload: { ...recipeNotice(), profile: "future-review" } },
    {
      prefix: "import-candidate-review-v1-",
      payload: { ...exactNotice(), profile: "candidate", decision: "futureDecision" },
    },
    { prefix: "import-event-", payload: { ...recipeNotice(), kind: "future-kind" } },
    { prefix: "import-event-", payload: missing },
  ];
  const { keys, read } = await queueFirst(t, events);
  const attemptKey = "import-event-recipe-" + missing.attemptId;
  await db.operationalState.create({
    data: {
      key: attemptKey,
      payload: { ...missing, status: "pending", notBefore: missing.completedAt },
      updatedAt: new Date(keys.length),
    },
  });
  keys.push(attemptKey);

  const send = () => Promise.reject(new Error("must not send"));
  assert.deepEqual(await drainImportEvents(databaseOf(db), send, keys.length), {
    delivered: 0,
    failed: 3,
    settled: { contract_mismatch: 1, attempt_missing: 1 },
  });
  for (const index of [0, 1, 2]) {
    const { status, notBefore, ...stored } = await read(index);
    assert.equal(status, "pending");
    assert(Date.parse(notBefore) > Date.now() + 14 * 60_000, "waits for the usual delay");
    assert.deepEqual(stored, events[index].payload, "the event itself stays complete");
  }
  assert.equal((await read(3)).reason, "contract_mismatch");
  const { status, reason } = await read(4);
  assert.deepEqual({ status, reason }, { status: "done", reason: "attempt_missing" });
});

test("an event that stays unreadable does not hold up newer events", async (t) => {
  const { keys, read } = await queueFirst(t, [
    { prefix: "import-event-", payload: { ...recipeNotice(), profile: "future-review" } },
    { prefix: "import-event-", payload: { kind: "repair", repairId: "b".repeat(64) } },
  ]);
  const send = () => Promise.reject(new Error("must not send"));
  assert.deepEqual(await drainImportEvents(databaseOf(db), send, 1), { delivered: 0, failed: 1 });
  // Due again before the newer event had its turn. Raw SQL keeps the time of the last try.
  await db.$executeRaw`UPDATE "OperationalState"
    SET payload = jsonb_set(payload, '{notBefore}', '"1970-01-01T00:00:00.000Z"') WHERE key = ${keys[0]}`;
  assert.deepEqual(await drainImportEvents(databaseOf(db), send, 1), {
    delivered: 0,
    failed: 0,
    settled: { retired: 1 },
  });
  assert.equal((await read(0)).status, "pending");
  assert.equal((await read(1)).status, "done");
});

test("retired agent commands are refused plainly, and only for an authorized client", async (t) => {
  const headers = useAgentSecret(t);
  const post = (operation: string, init = {}) =>
    POST(new Request(endpoint, { method: "POST", body: JSON.stringify({ operation }), ...init }));
  const states = await db.operationalState.count();
  for (const operation of ["claim", "resolve", "repair_claim", "repair_configure", "unknown"]) {
    assert.equal((await post(operation)).status, 401);
    const response = await post(operation, { headers });
    assert.equal(response.status, 410);
    assert.match((await response.json()).error, /^Retired/);
  }
  const get = (search: string, init = {}) => GET(new Request(endpoint + search, init));
  assert.equal((await get("?mode=watch")).status, 401);
  for (const search of ["", "?mode=watch", "?mode=repairs"])
    assert.equal((await get(search, { headers })).status, 410);
  for (const event of ["", "{", '{"kind":"repair"}', JSON.stringify("x".repeat(3_000))])
    assert.equal(
      (await get(`?mode=event&event=${encodeURIComponent(event)}`, { headers })).status,
      400,
    );
  assert.equal(await db.operationalState.count(), states);
});

test("the health check shows a receiver that the release has outgrown", async (t) => {
  const headers = useAgentSecret(t);
  const key = "import-receiver:v1";
  await db.operationalState.deleteMany({ where: { key } });
  t.after(() => db.operationalState.deleteMany({ where: { key } }));
  const health = async () => {
    const response = await receiverHealth();
    const { status, version } = await response.json();
    return [response.status, status, version];
  };
  assert.deepEqual(await health(), [200, "unknown", null]);
  const url = new URL(endpoint);
  url.searchParams.set("mode", "event");
  url.searchParams.set(
    "event",
    JSON.stringify({
      kind: "recipe",
      eventId: "d".repeat(64),
      sourceId: "source",
      attemptId: randomUUID(),
      notice: "fetch_error",
    }),
  );
  const ask = async () => (await GET(new Request(url, { headers }))).json();
  // The first receivers sent no version.
  assert.deepEqual(await ask(), { ready: false, obsolete: true });
  assert.deepEqual(await health(), [503, "outdated", 1]);
  url.searchParams.set("receiver", String(importReceiverVersion));
  url.searchParams.set("runbook", "/fixture/runbook.md");
  assert.deepEqual(await ask(), { ready: false, obsolete: true });
  assert.deepEqual(await health(), [200, "ok", importReceiverVersion]);
  url.searchParams.set("runbook", "a runbook\nwith a command");
  assert.equal((await GET(new Request(url, { headers }))).status, 400);
});
