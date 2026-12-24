import assert from "node:assert/strict";
import test from "node:test";
import {
  activePlanShare,
  shareableAttendance,
  sharesEverySeason,
} from "../lib/plan-share-policy.ts";

test("public attendance projects only recognized states and festival-slug-shaped keys", () => {
  assert.deepEqual(
    shareableAttendance({
      attendance: { festival: "going", "year:2030": "maybe", invalid: {}, extra: "secret" },
      seasonAttendance: { another: "maybe" },
      arbitrary: "not public",
    }),
    { festival: "going" },
  );
  assert.deepEqual(shareableAttendance({ attendance: ["going"] }), {});
});

test("an oversized stored plan is cut before its entries are read", () => {
  const attendance = {};
  let reads = 0;
  for (let index = 0; index < 5000; index += 1)
    Object.defineProperty(attendance, `festival-${index}`, {
      enumerable: true,
      get: () => {
        reads += 1;
        return "going";
      },
    });
  const shared = shareableAttendance({ attendance });
  assert.equal(Object.keys(shared).length, 1000);
  assert.equal(shared["festival-0"], "going");
  assert.equal(reads, 1000);
});

test("only newly scoped tokens with a future expiry are active", () => {
  const now = new Date("2030-01-01T00:00:00Z");
  const slug = "plan1-abcdefghijklmnopqrstuvwx";
  const expiresAt = new Date("2030-01-02T00:00:00Z");
  assert.equal(activePlanShare({ slug, expiresAt }, now), true);
  assert.equal(activePlanShare({ slug: slug.slice(6), expiresAt }, now), false);
  assert.equal(activePlanShare({ slug: slug.replace("plan1", "plan2"), expiresAt }, now), true);
  assert.equal(activePlanShare({ slug: slug.replace("plan1", "plan3"), expiresAt }, now), false);
  assert.deepEqual([slug, slug.replace("plan1", "plan2")].map(sharesEverySeason), [false, true]);
  assert.equal(activePlanShare({ slug, expiresAt: now }, now), false);
  assert.equal(activePlanShare({ slug, expiresAt: null }, now), false);
});
