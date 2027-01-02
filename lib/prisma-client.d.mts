import { PrismaClient, Prisma } from "@prisma/client";
import type { Pool, PoolClient } from "pg";
export const clientPools: WeakMap<PrismaClient, { pool: Pool; schema: string }>;
export const openConnections: Map<
  number | undefined,
  { client: PoolClient; endedTransactions: number }
>;
export function connectionUrl(address: string | URL): URL;
export function createPrismaClient(options?: {
  url?: string;
  log?: Prisma.PrismaClientOptions["log"];
}): PrismaClient;
