import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { databaseOf } from "../lib/database.ts";
import { createPrismaClient, openConnections } from "../lib/prisma-client.mjs";
import { within } from "../lib/transaction-bridge.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
test.after(() => db.$disconnect());
const stored = (key: string) => databaseOf(db).orm.public.OperationalState.where({ key }).first();

test("both versions write in one transaction, which ends for both", async () => {
  const [kept, undone] = [randomUUID(), randomUUID()];
  const write = (key: string, fail = false) =>
    db.$transaction(async (tx) => {
      await tx.operationalState.create({ data: { key, payload: { step: 1 } } });
      const { OperationalState } = (await within(tx)).orm.public;
      await OperationalState.where({ key }).updateAndCount({ payload: { step: 2 } });
      const { payload } = await tx.operationalState.findUniqueOrThrow({ where: { key } });
      assert.deepEqual(payload, { step: 2 });
      assert.equal(await stored(key), null, "not visible outside yet");
      if (fail) throw new Error("undo");
    });
  await write(kept);
  assert.deepEqual((await stored(kept))?.payload, { step: 2 });
  await assert.rejects(write(undone, true), /undo/);
  assert.equal(await stored(undone), null);
});

test("an inner transaction can fail without ending the outer one", async () => {
  const [outer, inner] = [randomUUID(), randomUUID()];
  await db.$transaction(async (tx) => {
    const database = await within(tx);
    await database.orm.public.OperationalState.create({ key: outer, payload: {} });
    const failed = database.transaction(async ({ orm }) => {
      await orm.public.OperationalState.create({ key: inner, payload: {} });
      await orm.public.OperationalState.create({ key: outer, payload: {} });
    });
    await assert.rejects(failed, { sqlState: "23505" });
  });
  assert.ok(await stored(outer));
  assert.equal(await stored(inner), null);
});

test("a whole client keeps working after its first query", async () => {
  const database = await within(db);
  const [first, second] = [randomUUID(), randomUUID()];
  await database.orm.public.OperationalState.create({ key: first, payload: {} });
  await db.$transaction((tx) => tx.operationalState.count());
  await database.orm.public.OperationalState.create({ key: second, payload: {} });
  assert.ok((await stored(first)) && (await stored(second)));
});

test("nothing is stored after version 7 has ended the transaction", async () => {
  const key = randomUUID();
  const { promise: started, resolve: start } = Promise.withResolvers<() => Promise<unknown>>();
  const timedOut = db.$transaction(
    async (tx) => {
      const { OperationalState } = (await within(tx)).orm.public;
      start(async () => OperationalState.create({ key, payload: {} }));
      await new Promise((resolve) => setTimeout(resolve, 200));
    },
    { timeout: 50 },
  );
  const write = await started;
  await assert.rejects(timedOut);
  await assert.rejects(write(), /already ended/);
  assert.equal(await stored(key), null);
});

test("a connection keeps no listeners of its finished transactions", async () => {
  const listeners = () =>
    db.$transaction(async (tx) => {
      await (await within(tx)).orm.public.OperationalState.select("key").first();
      const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
      const { client } = openConnections.get(pid)!;
      return [pid, client.listenerCount("error"), client.listenerCount("end")];
    });
  const first = await listeners();
  for (let count = 0; count < 12; count++) assert.deepEqual(await listeners(), first);
});
