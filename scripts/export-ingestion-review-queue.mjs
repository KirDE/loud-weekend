#!/usr/bin/env node
import { runCli } from "../lib/ingestion/review-queue.mjs";

process.exitCode = await runCli(process.argv.slice(2), process.env, {
  connect: async (url) => {
    const { createPrismaClient } = await import("../lib/prisma-client.mjs");
    const { databaseOf, readSnapshot } = await import("../lib/database.ts");
    const client = createPrismaClient({ url, log: [] });
    return {
      readSnapshot: (read) => readSnapshot(databaseOf(client), read, 30_000),
      close: () => client.$disconnect(),
    };
  },
  output: (json) => process.stdout.write(json),
});
