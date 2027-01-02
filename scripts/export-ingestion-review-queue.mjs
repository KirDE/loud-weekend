#!/usr/bin/env node
import { runCli } from "../lib/ingestion/review-queue.mjs";

process.exitCode = await runCli(process.argv.slice(2), process.env, {
  connect: async () => {
    const { closeDatabase, database, readSnapshot } = await import("../lib/database.ts");
    return {
      readSnapshot: (read) => readSnapshot(database, read, 30_000),
      close: closeDatabase,
    };
  },
  output: (json) => process.stdout.write(json),
});
