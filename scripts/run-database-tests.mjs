import { globSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { pathToFileURL } from "node:url";

/** One test may take this long. A longer one is cut or freed from work that it does not check. */
const budgetMs = 1000;
/** A test that hangs ends here. */
const timeout = 60_000;
/** The tests that are still too long. Nothing may be added. */
const listFile = "tests/over-budget.json";
/** These files start the site, so other jobs run them. */
const elsewhere = ["logo-serving", "page-size"];
const otherTimeZone = "Europe/Berlin";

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
 * @param {{ concurrency?: boolean | number, timeZone?: string }} options
 * @returns {Promise<Map<string, { file: string, ms: number }>>}
 */
async function runFiles(files, { concurrency = true, timeZone = "" } = {}) {
  process.env.TEST_DB_TIMEZONE = timeZone;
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
/** @param {Map<string, { file: string, ms: number }>} times */
const tooLong = (times) => [...times].filter(([, { ms }]) => ms > budgetMs);

/** @param {string[]} named */
async function main(named) {
  const files = named.length ? named : databaseTestFiles();
  const times = await runFiles(files);
  const moved = files.filter((file) => readFileSync(file, "utf8").includes("TEST_DB_TIMEZONE"));
  if (moved.length) await runFiles(moved, { timeZone: otherTimeZone });

  const known = new Set(JSON.parse(readFileSync(listFile, "utf8")));
  let over = tooLong(times).filter(([name]) => !known.has(name));
  // The files compete for the processor, and its speed varies. Only a test that is never fast enough is too long.
  for (let attempt = 0; attempt < 2 && over.length; attempt++) {
    const names = new Set(over.map(([name]) => name));
    const again = await runFiles([...new Set(over.map(([, { file }]) => file))], {
      concurrency: 1,
    });
    over = tooLong(again).filter(([name]) => names.has(name));
  }
  for (const [name, { ms }] of over)
    console.error(`Over the budget of ${budgetMs} ms: ${name} (${Math.round(ms)} ms)`);
  // A complete run also shows which entries of the list are out of date.
  const gone = named.length ? [] : [...known].filter((name) => !times.has(name));
  for (const name of gone) console.error(`Remove from ${listFile}, no such test: ${name}`);
  if (over.length || gone.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main(process.argv.slice(2));
