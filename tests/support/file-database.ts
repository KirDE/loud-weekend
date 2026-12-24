// Preload for test files that run at the same time: each file works in its own copy of the migrated database.
import { basename } from "node:path";
import pg from "pg";
import { requireLocalDisposableDatabase } from "./disposable-db.ts";

// The test runner loads this file too, but sets the variable only for the test files.
if (process.env.NODE_TEST_CONTEXT) {
  const template = requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const copy = `${template}_${basename(process.argv[1]).split(".")[0]}`;
  const url = new URL(process.env.DATABASE_URL!);
  // PostgreSQL refuses to copy a database that has other connections.
  url.pathname = "/postgres";
  const client = new pg.Client(url.href);
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS "${copy}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${copy}" TEMPLATE "${template}"`);
  await client.end();
  url.pathname = "/" + copy;
  process.env.DATABASE_URL = url.href;
}
