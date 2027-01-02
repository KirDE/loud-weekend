import type { PrismaClient } from "@prisma/client";
import postgres, { type PostgresClient } from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract } from "./contract/contract.d.ts";
import contractJson from "./contract/contract.json" with { type: "json" };
import { db } from "./db.ts";
import { clientPools } from "./prisma-client.mjs";

const contract = contractFromJson<Contract>(contractJson);

/** The Prisma 8 client. Queries move to it step by step, while version 7 owns the migrations (#1524). */
export type Database = PostgresClient<Contract>;

const databases = new WeakMap<object, Database>();

/** Prisma 8 on the connections of a version 7 client. Its $disconnect() ends both for good. */
export function databaseOf(client: PrismaClient): Database {
  const known = databases.get(client);
  if (known) return known;
  const connection = clientPools.get(client);
  if (!connection) throw new Error("This client was not made by createPrismaClient");
  // The contract names the schema of every table.
  if (connection.schema !== "public") throw new Error("Prisma 8 reads only the schema public");
  // The database gets its signature together with the move of the migrations.
  const database = postgres({ contract, pg: connection.pool, verifyContractSignature: false });
  databases.set(client, database);
  return database;
}

const globalForPrisma = globalThis as unknown as { prisma8?: Database };

/** Not in db.ts: loading Prisma 8 takes about half a second, and most scripts do not need it yet. */
export const database = globalForPrisma.prisma8 ?? databaseOf(db);
if (process.env.NODE_ENV !== "production") globalForPrisma.prisma8 = database;

/** A PostgreSQL list column can hold null, and Prisma 8 shows that in its type. Version 7 hid it. */
export function listValues<T>(values: readonly (T | null)[] | null): T[] {
  return (values ?? []).filter((value) => value !== null);
}
