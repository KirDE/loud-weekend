import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test, { after } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const client = new pg.Client(process.env.DATABASE_URL);
await client.connect();
after(() => client.end());

/** Removes the record of version 8 and adds the history of version 7, as in production and in older backups. */
await client.query(`
  DROP SCHEMA prisma CASCADE;
  CREATE TABLE IF NOT EXISTS "_prisma_migrations" (id text PRIMARY KEY)`);

const migrate = () => promisify(execFile)(process.execPath, ["scripts/migrate-database.ts"]);
const recorded = async () => {
  const signatures = "SELECT core_hash FROM prisma.signatures WHERE space = 'app'";
  return (await client.query(signatures)).rows.length;
};

test("a database of version 7 that differs from the first migration is refused", async () => {
  await client.query('ALTER TABLE "Festival" ALTER COLUMN "slug" DROP NOT NULL');
  await assert.rejects(
    migrate(),
    /The database differs from the contract: public\/Festival\/column:slug/,
  );
  assert.equal(await recorded(), 0);
  await client.query('ALTER TABLE "Festival" ALTER COLUMN "slug" SET NOT NULL');
});

test("a database of version 7 is taken over without running the first migration", async () => {
  const { stdout } = await migrate();
  assert.match(stdout, /took over[^]*Already up to date/);
  assert.equal(await recorded(), 1);
});
