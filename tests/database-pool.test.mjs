import assert from "node:assert/strict";
import test from "node:test";
import { createPool } from "../lib/database-pool.ts";

const address = "postgresql://app:secret@db.example.test:5433/site";

test("the address sets the limits of the pool and keeps what pg does not know out of it", () => {
  const { options } = createPool(`${address}?schema=public&connection_limit=3&pool_timeout=4`);
  assert.equal(options.connectionString, address);
  assert.deepEqual([options.max, options.connectionTimeoutMillis], [3, 4000]);
  const defaults = createPool(address).options;
  assert.deepEqual([defaults.max, defaults.connectionTimeoutMillis], [10, 10_000]);
  assert.equal(createPool(`${address}?connect_timeout=2`).options.connectionTimeoutMillis, 2000);
});

test("a wrong parameter or another schema is refused", () => {
  assert.throws(() => createPool(`${address}?connection_limit=0`), /must be positive/);
  assert.throws(
    () => createPool(`${address}?pool_timeout=soon`),
    /database parameter: pool_timeout$/,
  );
  assert.throws(() => createPool(`${address}?schema=other`), /only the schema public/);
});

test("without an address, nothing connects to a local database", async () => {
  await assert.rejects(createPool("").connect(), /DATABASE_URL is required/);
});
