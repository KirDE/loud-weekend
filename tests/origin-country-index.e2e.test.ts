import assert from "node:assert/strict";
import test, { after } from "node:test";
import { randomUUID } from "node:crypto";
import { db } from "./support/db.ts";
import { databaseOf } from "./support/prisma-client.mjs";
import { normalizePostalCode, searchOrigins } from "../lib/origin-gazetteer.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
after(() => db.$disconnect());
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
    const resultSet = await searchOrigins(databaseOf(db), {
      countryCode: "ZZ",
      query: "no matching place",
    });
    assert.deepEqual(resultSet, { available: true, places: [] });
  } finally {
    await db.geographicOrigin.deleteMany({ where: { id: { startsWith: prefix } } });
  }
});

test("a chosen country finds its postal codes with and without the country prefix", async () => {
  const prefix = `postal-prefix-${randomUUID()}-`;
  const stored = ["LV LV-2103", "LT 62001", "EE 10111", "LU L-1009", "IE D02", "GB L1", "GB GL1"];
  const search = async (countryCode: string | null, query: string) =>
    (await searchOrigins(databaseOf(db), { countryCode, query })).places.map(({ id }) =>
      id.slice(prefix.length),
    );
  try {
    await db.geographicOrigin.createMany({
      data: stored.map((row) => {
        const [countryCode, postalCode] = row.split(" ");
        const postalKey = normalizePostalCode(postalCode);
        const place = { name: "Fixture", searchName: "fixture", latitude: 50, longitude: 10 };
        return { ...place, id: prefix + row, countryCode, postalCode, postalKey };
      }),
    });
    const found = [
      ["LV", "LV-2103", "LV LV-2103"],
      ["LV", "2103", "LV LV-2103"],
      ["LT", "62001", "LT 62001"],
      ["LT", "LT-62001", "LT 62001"],
      ["EE", "10111", "EE 10111"],
      ["EE", "ee 10111", "EE 10111"],
      ["LU", "L-1009", "LU L-1009"],
      ["LU", "1009", "LU L-1009"],
      ["LU", "LU-1009", "LU L-1009"],
      ["IE", "D02", "IE D02"],
      ["IE", "IE-D02", "IE D02"],
      ["GB", "L1", "GB L1"],
      ["GB", "GB-L1", "GB L1"],
      ["GB", "GL1", "GB GL1"],
    ];
    const actual = [];
    for (const [country, query] of found)
      actual.push([country, query, ...(await search(country, query))]);
    assert.deepEqual(actual, found);
    assert.deepEqual(await search("LT", "LV-62001"), [], "a foreign prefix is no match");
    assert.deepEqual(await search(null, "LV-2103"), ["LV LV-2103"]);
    assert.deepEqual(await search(null, "2103"), [], "all countries: only as stored");
  } finally {
    await db.geographicOrigin.deleteMany({ where: { id: { startsWith: prefix } } });
  }
});
