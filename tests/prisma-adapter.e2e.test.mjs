import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { databaseOf } from "../lib/database.ts";
import { clientPools, createPrismaClient } from "../lib/prisma-client.mjs";
import { repairTransaction } from "../lib/ingestion/recipe-program/repair-case.ts";
import { isPrismaSerializationConflict } from "../lib/prisma-errors.ts";
import { validateDisposableDatabase } from "../scripts/prepare-test-db.mjs";

validateDisposableDatabase(process.env.DATABASE_URL);
test(
  "explicit URL/schema overrides, UTC-naive timestamps, rollbac" +
    "k and reconnect survive the adapter migration",
  async () => {
    const db = createPrismaClient();
    const schema = "adapter_" + randomUUID().replaceAll("-", "");
    const url = new URL(process.env.DATABASE_URL);
    url.searchParams.set("schema", schema);
    url.searchParams.set("connection_limit", "1");
    url.searchParams.set("pool_timeout", "3");
    const scoped = createPrismaClient({ url: url.toString() });
    const sentinel = new Error("rollback sentinel");
    try {
      await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
      await db.$executeRawUnsafe(
        `CREATE TABLE "${schema}"."OperationalState" (LIKE public."OperationalState" INCLUDING ALL)`,
      );
      assert.equal(await scoped.operationalState.count(), 0);
      await scoped.operationalState.create({ data: { key: "scoped", payload: { ok: true } } });
      assert.equal(await db.operationalState.findUnique({ where: { key: "scoped" } }), null);
      await assert.rejects(
        scoped.$transaction(async (tx) => {
          await tx.operationalState.update({
            where: { key: "scoped" },
            data: { payload: { ok: false } },
          });
          throw sentinel;
        }),
        (error) => error === sentinel,
      );
      await scoped.$disconnect();
      assert.deepEqual(
        (await scoped.operationalState.findUniqueOrThrow({ where: { key: "scoped" } })).payload,
        { ok: true },
      );
      for (const zone of ["UTC", "Europe/Berlin", "America/New_York"]) {
        await scoped.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
          await tx.$executeRawUnsafe(
            "CREATE TEMP TABLE adapter_timestamp_probe (at timestamp(3)) ON COMMIT DROP",
          );
          const instant = new Date("2027-07-01T01:23:45.678Z");
          await tx.$executeRaw`INSERT INTO adapter_timestamp_probe VALUES (${instant})`;
          const [actual] = await tx.$queryRaw`SELECT at FROM adapter_timestamp_probe`;
          assert.equal(actual.at.toISOString(), instant.toISOString(), zone);
        });
      }
    } finally {
      await scoped.$disconnect();
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.$disconnect();
    }
  },
);

/** Two parallel transactions wait here for each other. A repeated attempt passes at once. */
function meeting() {
  const { promise, resolve } = Promise.withResolvers();
  let waiting = 0;
  return () => (++waiting === 2 && resolve(), promise);
}

test("every form of a write conflict between parallel transactions is recognized", async (t) => {
  const db = createPrismaClient();
  const prefix = `write-conflict-${randomUUID()}`;
  const serializable = { isolationLevel: "Serializable" };
  const [a, b] = [`${prefix}-a`, `${prefix}-b`];
  t.after(async () => {
    await db.operationalState.deleteMany({ where: { key: { startsWith: prefix } } });
    await db.$disconnect();
  });
  await db.operationalState.createMany({ data: [a, b].map((key) => ({ key, payload: {} })) });

  /** Both count the rows and add one. PostgreSQL can refuse the second only when it commits. */
  const addInParallel = (name, run) => {
    const read = meeting();
    const secondWritten = Promise.withResolvers();
    const add = (order, beforeCommit) =>
      run(async (tx) => {
        await tx.operationalState.count();
        await read();
        await tx.operationalState.create({
          data: { key: `${prefix}-${name}-${order}`, payload: {} },
        });
        await beforeCommit();
        return order;
      });
    const first = add("first", () => secondWritten.promise);
    const second = add("second", () => (secondWritten.resolve(), first));
    return Promise.allSettled([first, second]);
  };

  await t.test("at commit", async () => {
    const [first, second] = await addInParallel("commit", (add) =>
      db.$transaction(add, serializable),
    );
    assert.equal(first.status, "fulfilled");
    assert.equal(second.reason.name, "DriverAdapterError");
    assert.equal(second.reason.cause.originalCode, "40001");
    assert.equal(isPrismaSerializationConflict(second.reason), true);
  });

  /** The same two steps for a transaction of Prisma 8. */
  const withPrisma8 =
    (add) =>
    ({ orm }) => {
      const { OperationalState } = orm.public;
      const count = () => OperationalState.aggregate((states) => ({ all: states.count() }));
      return add({
        operationalState: { count, create: ({ data }) => OperationalState.create(data) },
      });
    };
  await t.test("at commit in Prisma 8", async () => {
    const [first, second] = await addInParallel("commit-8", (add) =>
      databaseOf(db).transaction(withPrisma8(add), serializable),
    );
    assert.equal(first.status, "fulfilled");
    assert.equal(isPrismaSerializationConflict(second.reason), true, second.reason);
  });

  const updateStaleRow = (update) =>
    db.$transaction(async (tx) => {
      await tx.operationalState.findUniqueOrThrow({ where: { key: a } });
      await db.operationalState.update({ where: { key: a }, data: { payload: {} } });
      await update(tx);
    }, serializable);
  const statements = {
    P2034: (tx) => tx.operationalState.update({ where: { key: a }, data: { payload: {} } }),
    P2010: (tx) => tx.$executeRaw`UPDATE "OperationalState" SET payload = '{}' WHERE key = ${a}`,
  };
  for (const [code, update] of Object.entries(statements))
    await t.test(`in a statement reported as ${code}`, () =>
      assert.rejects(updateStaleRow(update), (error) => {
        assert.equal(error.code, code);
        return isPrismaSerializationConflict(error);
      }),
    );

  await t.test("in a statement of Prisma 8", () =>
    assert.rejects(
      databaseOf(db).transaction(async ({ orm }) => {
        const state = orm.public.OperationalState.where({ key: a });
        await state.first();
        await db.operationalState.update({ where: { key: a }, data: { payload: {} } });
        await state.updateAll({ payload: {} });
      }, serializable),
      (error) => isPrismaSerializationConflict(error),
    ),
  );

  await t.test("as a deadlock", async () => {
    const firstLocked = meeting();
    const lock = (tx, key) =>
      tx.$queryRaw`SELECT key FROM "OperationalState" WHERE key = ${key} FOR UPDATE`;
    const lockBoth = (first, second) =>
      db.$transaction(async (tx) => {
        await lock(tx, first);
        await firstLocked();
        await lock(tx, second);
      });
    const results = await Promise.allSettled([lockBoth(a, b), lockBoth(b, a)]);
    const refused = results.filter(({ status }) => status === "rejected");
    assert.equal(refused.length, 1);
    const error = refused[0].reason;
    assert.equal(error.meta.driverAdapterError.cause.originalCode, "40P01");
    assert.equal(isPrismaSerializationConflict(error), true);
  });

  await t.test("but not another refusal at commit", () =>
    assert.rejects(
      db.$transaction(async (tx) => {
        await tx.$executeRaw`
          CREATE TEMP TABLE commit_probe (id int UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP
        `;
        await tx.$executeRaw`INSERT INTO commit_probe VALUES (1), (1)`;
      }),
      (error) => {
        assert.equal(error.name, "DriverAdapterError");
        assert.equal(error.cause.originalCode, "23505");
        return !isPrismaSerializationConflict(error);
      },
    ),
  );

  await t.test("and a repair transaction refused at commit is repeated", async () => {
    const results = await addInParallel("repair", (add) =>
      repairTransaction(databaseOf(db), withPrisma8(add)),
    );
    assert.deepEqual(results, [
      { status: "fulfilled", value: "first" },
      { status: "fulfilled", value: "second" },
    ]);
  });
});

test("a client that only Prisma 8 has used closes its connections", async () => {
  const db = createPrismaClient();
  await databaseOf(db).orm.public.Festival.select("id").first();
  await db.$disconnect();
  assert.equal(clientPools.get(db).pool.totalCount, 0);
});
