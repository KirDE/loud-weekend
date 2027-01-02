import { PrismaClient, Prisma } from "@prisma/client";
import type { Pool } from "pg";
export const clientPools: WeakMap<PrismaClient, Pool>;
export function createPrismaClient(options?: {
  url?: string;
  log?: Prisma.PrismaClientOptions["log"];
}): PrismaClient;
