import assert from "node:assert/strict";
import test from "node:test";
import { analyticsCutoff, pruneAnalytics, retentionDaysFrom } from "../lib/analytics-retention.ts";

test("retention configuration accepts only whole days in the supported range", () => {
  assert.equal(retentionDaysFrom(undefined), 90);
  assert.equal(retentionDaysFrom("1"), 1);
  assert.equal(retentionDaysFrom("730"), 730);
  for (const value of ["0", "731", "1.5", "90days", "", "-2"]) {
    assert.throws(() => retentionDaysFrom(value), /integer from 1 to 730/);
  }
});

test("cutoff is an exclusive UTC day boundary", () => {
  assert.equal(
    analyticsCutoff(90, new Date("2026-09-01T23:59:59Z")).toISOString(),
    "2026-06-03T00:00:00.000Z",
  );
});

test("pruning removes the days of both aggregates before the cutoff", async () => {
  const deleted = [];
  const store = (count) => ({
    where: (condition) => ({
      deleteAndCount: async () => {
        condition({ day: { lt: (day) => deleted.push(day) } });
        return count;
      },
    }),
  });
  const database = { orm: { public: { AnalyticsDaily: store(2), ProductEventDaily: store(3) } } };
  const result = await pruneAnalytics(database, "90", new Date("2026-09-01T12:00:00Z"));
  assert.deepEqual(deleted, ["2026-06-03", "2026-06-03"]);
  assert.deepEqual(result, {
    deletedAggregateRows: 2,
    deletedProductEventRows: 3,
    cutoff: "2026-06-03T00:00:00.000Z",
    retentionDays: 90,
  });
});
