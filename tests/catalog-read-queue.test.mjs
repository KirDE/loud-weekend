import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createReadQueue } from "../lib/catalog/read-queue.ts";

test("requests that wait for a running read share the next one", async () => {
  const queue = createReadQueue();
  const first = Promise.withResolvers();
  let reads = 0;
  const countRead = async () => ++reads;
  const running = queue("home", () => first.promise);
  await nextTurn();
  const waiting = Array.from({ length: 5 }, () => queue("home", countRead));
  const other = queue("planner", countRead);
  await nextTurn();
  assert.equal(reads, 0, "no other read starts while one runs, whatever its key");
  first.resolve("before");
  assert.equal(await running, "before");
  assert.deepEqual(await Promise.all(waiting), [1, 1, 1, 1, 1]);
  assert.equal(await other, 2);
  assert.equal(await queue("home", countRead), 3, "a finished read is not reused");
});

test("a failed read reaches only its own callers", async () => {
  const queue = createReadQueue();
  const failed = queue("home", async () => {
    throw new Error("database unavailable");
  });
  const next = queue("planner", async () => "planner");
  await assert.rejects(failed, /database unavailable/);
  assert.equal(await next, "planner");
  assert.equal(await queue("home", async () => "home"), "home");
});

test("a read that never ends does not hold up later requests for ever", async () => {
  const queue = createReadQueue(20);
  void queue("home", () => new Promise(() => {}));
  await Promise.resolve();
  assert.equal(await queue("home", async () => "recovered"), "recovered");
});
