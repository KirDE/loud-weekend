import { globSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { pathToFileURL } from "node:url";

/** One test may take this long when its file runs alone. Cut a longer one, or free it from work it does not check. */
const budgetMs = 1000;
/** In a run of all files, a test shares the processor, and the speed of the CI machines varies. */
const sharedBudgetMs = 3 * budgetMs;
/** A test that hangs ends here. */
const timeout = 60_000;
/** The tests that are still too long. Nothing may be added. */
const listFile = "tests/over-budget.json";
/** These files start the site, so other jobs run them. */
const elsewhere = ["logo-serving", "page-size"];

export const databaseTestFiles = () =>
  globSync("tests/*.e2e.test.*")
    .filter((file) => !elsewhere.includes(basename(file).split(".")[0]))
    .sort();

/** @param {{ file: string, name: string }} test */
const inFile = ({ file, name }) => `${basename(file)}: ${name}`;
const preloads = [
  "tsx",
  "./tests/support/file-database.ts",
  "./tests/support/in-process-recipe-sandbox.mjs",
];
const execArgv = preloads.flatMap((name) => ["--import", name]);

/**
 * Every file works in its own copy of the database, so the files run at the same time.
 * @param {string[]} files
 * @param {{ concurrency?: boolean | number }} options
 * @returns {Promise<Map<string, { file: string, ms: number }>>}
 */
async function runFiles(files, { concurrency = true } = {}) {
  const times = new Map();
  const stream = run({ files, concurrency, timeout, execArgv });
  for (const event of ["test:pass", "test:fail"])
    stream.on(event, ({ nesting, name, file, details }) => {
      if (event === "test:fail") process.exitCode = 1;
      if (nesting === 0 && file)
        times.set(inFile({ file, name }), { file, ms: details.duration_ms });
    });
  const report = stream.compose(new spec());
  report.pipe(process.stdout, { end: false });
  await new Promise((resolve, reject) => report.on("end", resolve).on("error", reject));
  return times;
}
/** @param {string[]} args Files, or `--shard=1/3` for the first third of all files. None means all files. */
async function main(args) {
  const [, part, parts] = args[0]?.match(/^--shard=(\d+)\/(\d+)$/) ?? [];
  const alone = args.length > 0 && !part;
  const all = databaseTestFiles();
  const files = alone
    ? args
    : all.filter((_, i) => !part || i % Number(parts) === Number(part) - 1);
  if (!files.length) throw new Error("No test files");
  const times = await runFiles(files, { concurrency: !alone });

  const limit = alone ? budgetMs : sharedBudgetMs;
  const known = new Set(JSON.parse(readFileSync(listFile, "utf8")));
  const problems = [];
  /** @param {[string, { ms: number }]} test */
  const isLong = ([name, { ms }]) => ms > limit && !known.has(name);
  let long = [...times].filter(isLong);
  // A slow CI machine must not stop a release, so a second measurement without other tests decides.
  if (long.length && !alone) {
    const again = [...new Set(long.map(([, { file }]) => file))];
    console.log(`Measure again without other tests: ${again.map((file) => basename(file))}`);
    long = [...(await runFiles(again, { concurrency: false }))].filter(isLong);
  }
  for (const [name, { ms }] of long)
    problems.push(`Over the budget of ${limit} ms: ${name} (${Math.round(ms)} ms)`);
  // An entry for a test that is gone would allow a new slow test with the same name.
  const names = new Set(files.map((file) => basename(file)));
  for (const name of known)
    if (names.has(name.split(": ", 1)[0]) && !times.has(name))
      problems.push(`Remove from ${listFile}, no such test: ${name}`);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main(process.argv.slice(2));
