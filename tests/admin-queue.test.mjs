import assert from "node:assert/strict";
import test from "node:test";
import { adminQueueHref, adminQueueStart, parseAdminQueue } from "../lib/admin-queue.ts";

const parsed = (href) =>
  parseAdminQueue(Object.fromEntries(new URL(href, "https://admin.example.test").searchParams));

test("queue links keep the view and both list positions", () => {
  const query = { view: "conflicts", changes: 99, submissions: 200 };
  assert.deepEqual(parsed(adminQueueHref(query)), query);
});

test("unknown queue parameters fall back to the start of the pending changes", () => {
  const first = { view: "pending", changes: 0, submissions: 0 };
  assert.deepEqual(parseAdminQueue({}), first);
  assert.deepEqual(
    parseAdminQueue({ view: "toString", changes: "-1", submissions: ["100", "200"] }),
    first,
  );
  assert.deepEqual(parseAdminQueue({ changes: "1e3", submissions: "9999999999" }), first);
});

test("a start behind the last row opens the last page", () => {
  assert.equal(adminQueueStart(99, 101), 99);
  assert.equal(adminQueueStart(200, 101), 100);
  assert.equal(adminQueueStart(100, 100), 0);
  assert.equal(adminQueueStart(100, 0), 0);
});
