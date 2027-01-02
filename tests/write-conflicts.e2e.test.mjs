import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeDatabase, database } from "../lib/database.ts";
import { isWriteConflict } from "../lib/database-errors.ts";
import { repairTransaction } from "../lib/ingestion/recipe-program/repair-case.ts";

const { sql } = database.raw;
const prefix = `write-conflict-${randomUUID()}`;
const [a, b] = [`${prefix}-a`, `${prefix}-b`];
const serializable = { isolationLevel: "Serializable" };
const row = ({ orm }, key) => orm.public.OperationalState.where({ key });
const run = (tx, statement) => tx.execute(statement.affectedCount().build());

test.before(() =>
  database.orm.public.OperationalState.createAll([a, b].map((key) => ({ key, payload: {} }))),
);
test.after(async () => {
  await run(database, sql`DELETE FROM "OperationalState" WHERE starts_with(key, ${prefix})`);
  await closeDatabase();
});

/** Two parallel transactions wait here for each other. A repeated attempt passes at once. */
function meeting() {
  const { promise, resolve } = Promise.withResolvers();
  let waiting = 0;
  return () => (++waiting === 2 && resolve(), promise);
}

/** Both count the rows and add one. PostgreSQL can refuse the second only when it commits. */
function addInParallel(name, transaction) {
  const read = meeting();
  const secondWritten = Promise.withResolvers();
  const add = (order, beforeCommit) =>
    transaction(async ({ orm }) => {
      const { OperationalState } = orm.public;
      await OperationalState.aggregate((states) => ({ all: states.count() }));
      await read();
      await OperationalState.create({ key: `${prefix}-${name}-${order}`, payload: {} });
      await beforeCommit();
      return order;
    });
  const first = add("first", () => secondWritten.promise);
  const second = add("second", () => (secondWritten.resolve(), first));
  return Promise.allSettled([first, second]);
}

test("a write conflict at commit is recognized", async () => {
  const [first, second] = await addInParallel("commit", (add) =>
    database.transaction(add, serializable),
  );
  assert.equal(first.status, "fulfilled");
  assert.ok(isWriteConflict(second.reason), second.reason);
});

test("a write conflict in a statement is recognized", () =>
  assert.rejects(
    database.transaction(async (tx) => {
      await row(tx, a).first();
      await row(database, a).updateAll({ payload: {} });
      await row(tx, a).updateAll({ payload: {} });
    }, serializable),
    isWriteConflict,
  ));

test("a deadlock is a write conflict", async () => {
  const firstLocked = meeting();
  const lockBoth = (first, second) =>
    database.transaction(async (tx) => {
      // PostgreSQL looks for a deadlock only after a second.
      await run(tx, sql`SET LOCAL deadlock_timeout = '20ms'`);
      await row(tx, first).updateAll({ payload: {} });
      await firstLocked();
      await row(tx, second).updateAll({ payload: {} });
    });
  const results = await Promise.allSettled([lockBoth(a, b), lockBoth(b, a)]);
  const refused = results.filter(({ status }) => status === "rejected");
  assert.equal(refused.length, 1);
  assert.ok(isWriteConflict(refused[0].reason));
});

test("another refusal at commit is not a write conflict", () =>
  assert.rejects(
    database.transaction(async (tx) => {
      await run(
        tx,
        sql`CREATE TEMP TABLE commit_probe (id int UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP`,
      );
      await run(tx, sql`INSERT INTO commit_probe VALUES (1), (1)`);
    }),
    (error) => !isWriteConflict(error) && /duplicate key|23505/.test(`${error} ${error.cause}`),
  ));

test("a repair transaction refused at commit is repeated", async () => {
  const results = await addInParallel("repair", (add) => repairTransaction(database, add));
  assert.deepEqual(results, [
    { status: "fulfilled", value: "first" },
    { status: "fulfilled", value: "second" },
  ]);
});
