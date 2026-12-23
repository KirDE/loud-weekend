import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GET, POST } from "../app/api/ingestion/agent/route.ts";
import { db } from "../lib/db.ts";
import { drainImportEvents } from "../lib/ingestion/import-events.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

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
    })),
  });
  const send = () => Promise.reject(new Error("must not send"));
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 0, failed: 0 });
  const rows = await db.operationalState.findMany({
    where: { key: { in: keys } },
    orderBy: { updatedAt: "asc" },
  });
  for (const { payload, leaseOwner } of rows) {
    assert.equal((payload as { status: string }).status, "done");
    assert.equal(leaseOwner, null);
  }
  assert.equal(rows.length, notices.length, "history stays readable");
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
