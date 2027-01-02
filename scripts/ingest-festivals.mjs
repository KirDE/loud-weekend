import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { databaseOf } from "../lib/database.ts";
import { db } from "../lib/db.ts";
import { claimNextDueSource } from "../lib/ingestion/lease.ts";
import { purgeDueRecipeCaptureBodies } from "../lib/ingestion/recipes/capture-store.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";

const args = process.argv.slice(2);
if (!process.env.DATABASE_URL || !args.includes("--db-due") || !args.includes("--publish"))
  throw new Error("The importer requires DATABASE_URL, --db-due and --publish");
// One source runs per call, so any failure fails the call: no other limit is accepted.
const known = /^--(?:db-due|publish|scheduled|output=.+|max-fetch-errors=0)$/;
if (!args.every((value) => known.test(value))) throw new Error("Unknown importer option");
const outputDirectory = path.resolve(
  args.find((value) => value.startsWith("--output="))?.slice("--output=".length) ??
    "outputs/ingestion",
);
await mkdir(outputDirectory, { recursive: true });

/** Host scripts read only these fixed labels, never a source URL or exception text. */
const reportFailureStage = (stage) => console.error(`db_due_failure_stage=${stage}`);

async function atStage(stage, work) {
  try {
    return await work();
  } catch (error) {
    reportFailureStage(stage);
    throw error;
  }
}

// Only the scheduler tick passes --scheduled. The label records who started the run and grants nothing.
const trigger = args.includes("--scheduled") ? "SCHEDULE" : "MANUAL";
const failureStages = { fetch_error: "fetch", parser_error: "extraction" };

function summarize({ status, reason = null }) {
  const deferred = status === "deferred";
  const review = status === "reviewPending";
  const published = status === "published";
  const processed = published || review || status === "unchanged";
  const failed = status === "failed";
  return {
    status: deferred ? "RECIPE_DEFERRED" : failed ? "FAILED" : "COMPLETED",
    dryRun: false,
    totalSources: 1,
    attempted: Number(!deferred),
    processed: Number(processed),
    published: Number(published),
    reviewRequired: Number(review),
    fetchErrors: Number(failed),
    recipeOutcome: status,
    recipeReason: reason,
  };
}

async function runDueSource() {
  await atStage("capture_cleanup", () => purgeDueRecipeCaptureBodies(databaseOf(db)));
  const claim = await atStage("claim", () =>
    claimNextDueSource(databaseOf(db), {
      owner: randomUUID(),
      now: new Date(),
      ttlMs: 30 * 60_000,
    }),
  );
  if (!claim) {
    console.log(JSON.stringify({ status: "NO_DUE_SOURCES", attempted: 0 }));
    return;
  }
  const result =
    claim.kind === "recipe"
      ? await executeDueRecipe(databaseOf(db), claim, {
          trigger,
          sourceCommit: process.env.GITHUB_SHA || "local",
        })
      : { status: "failed", reason: claim.reason };
  const summary = summarize(result);
  await writeFile(path.join(outputDirectory, "summary.json"), JSON.stringify(summary) + "\n");
  console.log(JSON.stringify(summary));
  if (summary.status === "FAILED") {
    reportFailureStage(failureStages[result.reason] ?? "source_setup");
    process.exitCode = 2;
  }
}

try {
  await runDueSource();
} finally {
  await db.$disconnect();
}
process.exit(process.exitCode ?? 0);
