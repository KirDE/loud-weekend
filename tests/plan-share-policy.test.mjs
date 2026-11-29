import assert from "node:assert/strict";
import test from "node:test";
import { activePlanShare, shareableAttendance } from "../lib/plan-share-policy.ts";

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

test("only newly scoped tokens with a future expiry are active", () => {
  const now = new Date("2030-01-01T00:00:00Z");
  const slug = "plan1-abcdefghijklmnopqrstuvwx";
  const expiresAt = new Date("2030-01-02T00:00:00Z");
  assert.equal(activePlanShare({ slug, expiresAt }, now), true);
  assert.equal(activePlanShare({ slug: slug.slice(6), expiresAt }, now), false);
  assert.equal(activePlanShare({ slug, expiresAt: now }, now), false);
  assert.equal(activePlanShare({ slug, expiresAt: null }, now), false);
});
