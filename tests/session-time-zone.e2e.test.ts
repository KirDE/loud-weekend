import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const budgets = databaseOf(db).orm.public.ImporterRecipeOriginBudget;
const expiresAt = new Date("2027-07-01T01:23:45.678Z");

test.after(() => db.$disconnect());

test("both Prisma versions store and read the same time on a server in Berlin", async () => {
  const [zone] = await db.$queryRaw<[{ session: string; server: string }]>`
    SELECT current_setting('TimeZone') AS session,
      (SELECT split_part(setting, '=', 2) FROM pg_db_role_setting, unnest(setconfig) setting
        WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND setting ILIKE 'timezone=%') AS server`;
  assert.deepEqual(zone, { session: "UTC", server: "Europe/Berlin" });

  const [seven, eight] = [randomUUID(), randomUUID()];
  await db.importerRecipeOriginBudget.create({ data: { origin: seven, owner: seven, expiresAt } });
  await budgets.create({ origin: eight, owner: eight, expiresAt });
  for (const origin of [seven, eight]) {
    const stored = await db.importerRecipeOriginBudget.findUnique({ where: { origin } });
    assert.deepEqual(stored?.expiresAt, expiresAt);
    assert.deepEqual((await budgets.where({ origin }).first())?.expiresAt, expiresAt);
    const [{ exact }] = await db.$queryRaw<[{ exact: boolean }]>`
      SELECT "expiresAt" = '2027-07-01T01:23:45.678Z'::timestamptz AS exact
      FROM "ImporterRecipeOriginBudget" WHERE origin = ${origin}`;
    assert.equal(exact, true);
    await budgets.where({ origin }).deleteAll();
  }
});
