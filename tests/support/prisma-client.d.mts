import { PrismaClient, Prisma } from "@prisma/client";
import type { Pool, PoolClient } from "pg";
import type { Database } from "../../lib/database.ts";
export const clientPools: WeakMap<PrismaClient, Pool>;
export const databases: WeakMap<object, Database>;
export const openConnections: Map<
  number | undefined,
  { client: PoolClient; endedTransactions: number }
>;
export function createPrismaClient(options?: {
  url?: string;
  pool?: Pool;
  log?: Prisma.PrismaClientOptions["log"];
}): PrismaClient;
export function databaseOf(client: PrismaClient): Database;
