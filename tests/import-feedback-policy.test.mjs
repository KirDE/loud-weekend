import assert from "node:assert/strict";
import test from "node:test";
import { failureRetryAt, DEPRECATED_AFTER_MS } from "../lib/ingestion/failure-policy.ts";
const now = new Date("2026-10-10T00:00:00Z");
test("failure backoff uses exactly 1h,6h,1d,3d,1w and stays weekly", () => {
  [1, 6, 24, 72, 168, 168].forEach((hours, i) =>
    assert.equal(failureRetryAt(i + 1, now).getTime() - now.getTime(), hours * 3600000),
  );
  assert.equal(DEPRECATED_AFTER_MS, 21 * 86400000);
  assert.throws(() => failureRetryAt(0));
});
