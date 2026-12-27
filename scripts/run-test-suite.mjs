import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const tsx = ["--import", "tsx"];
const oneByOne = "--test-concurrency=1";

/**
 * The Node options of each suite. The test files themselves name their suites in the first line, for example
 * "// test-suite: catalog-db" or "// test-suite: logo-serving, runtime". A list here would conflict in Git.
 * @type {Record<string, string[]>}
 */
export const suites = {
  "admin-auth": tsx,
  "admin:integration": [oneByOne],
  "artist-enrichment": ["--experimental-strip-types"],
  "artist-enrichment-db": ["--experimental-strip-types", oneByOne],
  "artist-links-db": tsx,
  "artist-media-db": tsx,
  "catalog-db": [...tsx, oneByOne],
  "catalog-repository": tsx,
  "due-worker": [...tsx, oneByOne],
  "ingestion-db": [...tsx, oneByOne],
  "ingestion-review-queue": [],
  integration: [oneByOne],
  "logo-assets": [...tsx, oneByOne],
  "logo-serving": tsx,
  "logo-serving-db": tsx,
  "notifications:e2e": [...tsx, oneByOne],
  "persistence-db": [...tsx, oneByOne],
  "playlist-queue": [...tsx, oneByOne],
  runtime: tsx,
  sources: tsx,
};

/** @param {string} suite */
function requireSuite(suite, source = "The command") {
  if (!Object.hasOwn(suites, suite))
    throw new Error(
      `${source} names the unknown test suite "${suite}". Known: ${Object.keys(suites).join(", ")}`,
    );
}

/**
 * The files of a suite in the order in which Node runs them.
 * @param {string} suite
 */
export function suiteFiles(suite, root = ".") {
  requireSuite(suite);
  const files = globSync("tests/**/*.test.*", { cwd: root }).filter((file) => {
    const marker = readFileSync(join(root, file), "utf8").match(/^\/\/ test-suite: (.*)/);
    const names = marker ? marker[1].split(", ") : [];
    for (const name of names) requireSuite(name, file);
    return names.includes(suite);
  });
  // Without a file name, Node would run every test file that it finds.
  if (!files.length)
    throw new Error(`No test file names the test suite "${suite}" in its first line`);
  return files.sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const suite = process.argv[2] ?? "";
  const files = suiteFiles(suite);
  const args = [...suites[suite], "--test", ...files];
  console.log(`> node ${args.join(" ")}`);
  const { error, status } = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (error) throw error;
  process.exitCode = status ?? 1;
}
