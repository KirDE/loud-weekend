// Preload for test files that run at the same time: each file works in its own copy of the prepared database.
import { basename } from "node:path";
import pg from "pg";
import { requireLocalDisposableDatabase } from "./disposable-db.ts";

// The test runner loads this file too, but sets the variable only for the test files.
if (process.env.NODE_TEST_CONTEXT) {
  const prepared = process.env.DATABASE_URL!;
  const template = requireLocalDisposableDatabase(prepared);
  const copy = `${template}_${basename(process.argv[1]).split(".")[0]}`.slice(0, 63);
  const url = new URL(prepared);
  // PostgreSQL refuses to copy a database that has other connections.
  url.pathname = "/postgres";
  const client = new pg.Client(url.href);
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS "${copy}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${copy}" TEMPLATE "${template}"`);
  // Nobody needs the copy after a crash, so a commit does not wait for the disk.
  await client.query(`ALTER DATABASE "${copy}" SET synchronous_commit TO off`);
  const timeZone = process.env.TEST_DB_TIMEZONE;
  if (timeZone)
    await client.query(`ALTER DATABASE "${copy}" SET TimeZone TO ${pg.escapeLiteral(timeZone)}`);
  await client.end();
  url.pathname = "/" + copy;
  process.env.DATABASE_URL = url.href;
  // Some tests read the address from a variable of their own.
  for (const name of ["ARTIST_ENRICHMENT", "PLAYLIST", "SPOTIFY_STATS"])
    process.env[`${name}_TEST_DATABASE_URL`] = url.href;
  process.env.AUTH_SECRET ??= "database-test-only-not-for-runtime";
}
