import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { db } from "../lib/db.ts";
import { searchOrigins } from "../lib/origin-gazetteer.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
type Plan = {
  "Node Type": string;
  "Index Name"?: string;
  "Index Cond"?: string;
  "Rows Removed by Filter"?: number;
  Plans?: Plan[];
};
function flatten(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(flatten)];
}
test("late-imported country availability uses an indexed predicate instead of a gazetteer sweep", async () => {
  const prefix = `country-index-${randomUUID()}-`;
  try {
    await db.$executeRaw`INSERT INTO "GeographicOrigin"
      (id, "countryCode", name, "searchName", latitude, longitude)
      SELECT ${prefix} || n, 'ZY', 'Fixture city', 'fixture city', 50, 10
      FROM generate_series(1, 20000) n`;
    await db.geographicOrigin.create({
      data: {
        id: prefix + "target",
        countryCode: "ZZ",
        name: "Target fixture",
        searchName: "target fixture",
        latitude: 50,
        longitude: 10,
      },
    });
    await db.$executeRawUnsafe('ANALYZE "GeographicOrigin"');
    const [result] = await db.$queryRaw<Array<{ "QUERY PLAN": Array<{ Plan: Plan }> }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id FROM "GeographicOrigin" WHERE "countryCode" = 'ZZ' LIMIT 1
    `;
    const nodes = flatten(result["QUERY PLAN"][0].Plan);
    console.log(
      JSON.stringify({
        countryAvailabilityPlan: nodes.map((node) => ({
          type: node["Node Type"],
          index: node["Index Name"],
          condition: node["Index Cond"],
          removed: node["Rows Removed by Filter"] ?? 0,
        })),
      }),
    );
    assert.ok(
      nodes.some((node) => node["Index Cond"]?.includes('"countryCode"')),
      "availability must use a countryCode index condition",
    );
    assert.equal(
      nodes.reduce((sum, node) => sum + (node["Rows Removed by Filter"] ?? 0), 0),
      0,
    );
    const resultSet = await searchOrigins(db, { countryCode: "ZZ", query: "no matching place" });
    assert.deepEqual(resultSet, { available: true, places: [] });
  } finally {
    await db.geographicOrigin.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.$disconnect();
  }
});
