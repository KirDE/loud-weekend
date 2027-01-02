import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { openDatabase } from "../../lib/database.ts";
import { createPool } from "../../lib/database-pool.ts";

// The application uses Prisma 8. The fixtures of older tests still use the client of version 7 (#1524).

/** The pool of every client, for its queries of version 8. */
export const clientPools = new WeakMap();
/** Version 8 of every client. */
export const databases = new WeakMap();

/**
 * Every open connection by the process ID of its PostgreSQL backend, and how many transactions it has ended.
 * tests/support/transaction-bridge.ts needs both.
 */
export const openConnections = new Map();

/** @param {import("pg").Pool} pool */
function watchConnections(pool) {
  pool.on("connect", (client) => {
    const connection = { client, endedTransactions: 0 };
    const query = client.query;
    client.query = (...args) => {
      const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
      if (text === "COMMIT" || text === "ROLLBACK") connection.endedTransactions += 1;
      return Reflect.apply(query, client, args);
    };
    openConnections.set(client.processID, connection);
  });
  pool.on("remove", (client) => openConnections.delete(client.processID));
}

/** A client of version 7. Its $disconnect() also ends the pool. */
export function createPrismaClient({
  url = process.env.DATABASE_URL,
  pool = createPool(url),
  ...options
} = {}) {
  watchConnections(pool);
  const client = new PrismaClient({
    ...options,
    adapter: new PrismaPg(pool, { disposeExternalPool: true }),
  });
  // Version 7 ends the pool only if it has used it. The idle connections of version 8 would keep a test running.
  const disconnect = client.$disconnect;
  client.$disconnect = async () => {
    await disconnect.call(client);
    if (!pool.ending) await pool.end();
  };
  clientPools.set(client, pool);
  return client;
}

/** Prisma 8 on the connections of a version 7 client. */
export function databaseOf(client) {
  const pool = clientPools.get(client);
  if (!pool) throw new Error("This client was not made by createPrismaClient");
  return databases.getOrInsertComputed(client, () => openDatabase(pool));
}
