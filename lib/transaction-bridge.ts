import type { Prisma, PrismaClient } from "@prisma/client";
import postgres from "@prisma/orm-postgres/runtime";
import { contract, databaseOf, type Database } from "./database.ts";
import { openConnections } from "./prisma-client.mjs";

/** Exported for a test that replaces the whole database. */
export const bridges = new WeakMap<Prisma.TransactionClient, Promise<Database>>();

/**
 * Prisma 8 inside an open transaction of version 7, so that a function can move before the callers that own its
 * transaction (#1524). It goes away with the last of them.
 */
export function within(transaction: Prisma.TransactionClient): Promise<Database> {
  const known = bridges.get(transaction);
  if (known) return known;
  // The type also allows a whole client. Its queries have no common connection, so they use its pool.
  const bridge =
    "$connect" in transaction
      ? Promise.resolve(databaseOf(transaction as PrismaClient))
      : openBridge(transaction);
  bridges.set(transaction, bridge);
  return bridge;
}

/** A transaction that Prisma 8 opens itself becomes a savepoint: its COMMIT would end the outer one. */
const savepoints: Record<string, string> = {
  COMMIT: "RELEASE SAVEPOINT inner_transaction",
  ROLLBACK: "ROLLBACK TO SAVEPOINT inner_transaction",
};
const asSavepoint = (statement: unknown) => {
  if (typeof statement !== "string") return statement;
  if (statement.startsWith("BEGIN")) return "SAVEPOINT inner_transaction";
  return savepoints[statement] ?? statement;
};

async function openBridge(transaction: Prisma.TransactionClient) {
  const [{ pid }] = await transaction.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
  const connection = openConnections.get(pid);
  if (!connection) throw new Error("This transaction is not from createPrismaClient");
  const { client, endedTransactions } = connection;
  const pg: typeof client = new Proxy(client, {
    get(target, name) {
      if (name === "release") return () => {};
      // Prisma 8 would watch the connection for good, and each transaction would add its listeners. A lost
      // connection already fails the running query, and version 7 then removes it from the pool.
      if (name === "on") return () => pg;
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      if (name !== "query") return value.bind(target);
      return (statement: unknown, ...rest: unknown[]) => {
        // Version 7 ends a transaction that takes too long. A later statement would then be stored at once.
        if (connection.endedTransactions !== endedTransactions)
          throw new Error("The transaction has already ended");
        return Reflect.apply(value, target, [asSavepoint(statement), ...rest]);
      };
    },
  });
  return postgres({ contract, pg, verifyContractSignature: false });
}
