import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { IMPORT_EVENT_REASONS } from "../lib/ingestion/import-event-queue.ts";

const execute = promisify(execFile);
// Child diagnostics can contain URLs or exception text. Relay only one known
// collection/maintenance label; keep every other byte inside the child result.
function collectionFailureStage(stderr) {
  if (typeof stderr !== "string" || Buffer.byteLength(stderr) > 65536) return;
  const labels = stderr.split("\n").filter((line) => line.includes("db_due_failure_stage="));
  if (labels.length !== 1) return;
  const known = /^db_due_failure_stage=(capture_cleanup|claim|fetch|extraction|source_setup)$/;
  return known.exec(labels[0])?.[1];
}

function drainCount(value, limit) {
  if (!Number.isInteger(value) || value < 0 || value > limit)
    throw new Error("Invalid drain result");
  return value;
}

// Separate bounded operations: never skip drain because fetching failed or was idle.
export async function runTick(run) {
  const counts = {
    fetch_ok: 0,
    idle: 0,
    fetch_error: 0,
    drain_ok: 0,
    drain_error: 0,
    delivered: 0,
  };
  try {
    const summary = await run("fetch");
    if (
      summary.attempted === 0 &&
      (summary.status === "NO_DUE_SOURCES" ||
        (summary.status === "RECIPE_DEFERRED" && summary.fetchErrors === 0))
    )
      counts.idle = 1;
    else if (
      summary.attempted === 1 &&
      summary.fetchErrors === 0 &&
      ["COMPLETED", "PARTIAL"].includes(summary.status)
    )
      counts.fetch_ok = 1;
    else throw new Error("Invalid bounded fetch result");
  } catch (error) {
    counts.fetch_error = 1;
    const stage = collectionFailureStage(error?.stderr);
    if (stage) counts.stage = stage;
  }
  try {
    const { delivered, importEvents, festivalRequests, requestReplies } = await run("drain");
    // One drain handles at most ten import events. Relay only their counts and fixed reason codes.
    const settled = Object.entries(importEvents.settled ?? {}).map(([reason, count]) => {
      if (!IMPORT_EVENT_REASONS.includes(reason)) throw new Error("Invalid drain result");
      return `${reason}:${drainCount(count, 10)}`;
    });
    Object.assign(counts, {
      delivered: drainCount(delivered, 100),
      import_failed: drainCount(importEvents.failed, 10),
      ...(festivalRequests.failed && {
        request_failed: drainCount(festivalRequests.failed, 1),
      }),
      ...(requestReplies.failed && { reply_failed: drainCount(requestReplies.failed, 10) }),
      ...(settled.length && { import_settled: settled.join(",") }),
      drain_ok: 1,
    });
  } catch {
    counts.drain_error = 1;
  }
  return counts;
}

export function isTickEntrypoint(argument) {
  try {
    return (
      Boolean(argument) &&
      realpathSync(path.resolve(argument)) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isTickEntrypoint(process.argv[1])) {
  if (process.argv.length !== 2 || !process.env.DATABASE_URL) process.exitCode = 2;
  else {
    let output;
    try {
      output = await mkdtemp("/opt/festival-radar/shared/ingestion/.db-due-tick.");
      const counts = await runTick(async (operation) => {
        const args =
          operation === "fetch"
            ? [
                "scripts/ingest-festivals.mjs",
                "--db-due",
                "--publish",
                "--scheduled",
                "--max-fetch-errors=0",
                `--output=${output}`,
              ]
            : ["scripts/drain-ingestion-notifications.mjs", "--db-due"];
        const { stdout } = await execute(process.execPath, args, {
          cwd: process.cwd(),
          timeout: operation === "fetch" ? 1_100_000 : 120_000,
          maxBuffer: 1024 * 1024,
        });
        return JSON.parse(stdout);
      });
      console.log(
        "DB_DUE_TICK " +
          Object.entries(counts)
            .map(([key, value]) => `${key}=${value}`)
            .join(" "),
      );
      if (counts.fetch_error || counts.drain_error) process.exitCode = 1;
    } catch {
      console.error("DB due tick unavailable");
      process.exitCode = 1;
    } finally {
      if (output) await rm(path.resolve(output), { recursive: true, force: true });
    }
  }
}
