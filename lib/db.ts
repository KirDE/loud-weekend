import { databaseOf } from "./database.ts";
import { createPrismaClient } from "./prisma-client.mjs";
import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const db = globalForPrisma.prisma ?? createPrismaClient();
if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;

/** Prisma 8 on the same connections. New queries use it (#1524). */
export const database = databaseOf(db);
