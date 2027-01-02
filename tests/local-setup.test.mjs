import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "dotenv";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
const seed = fileURLToPath(new URL("./support/seed-database.ts", import.meta.url));

/** The refusal of the seed in a directory whose .env holds only the given database address. */
async function seedRefuses(databaseUrl, stderr) {
  const directory = await mkdtemp(join(tmpdir(), "local-setup-"));
  try {
    await writeFile(join(directory, ".env"), `DATABASE_URL=${databaseUrl}\n`);
    const env = { ...process.env };
    delete env.DATABASE_URL;
    const args = ["--import", import.meta.resolve("tsx"), seed];
    const run = promisify(execFile)(process.execPath, args, { cwd: directory, env });
    await assert.rejects(run, { stderr });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test(".env.example defines every name once, so an entered value is not replaced", () => {
  const names = [...example.matchAll(/^(\w+)=/gm)].map((match) => match[1]);
  assert.deepEqual(
    names.filter((name, index) => names.indexOf(name) !== index),
    [],
  );
});

test("the database in .env.example can be seeded", () => {
  assert.doesNotThrow(() => requireLocalDisposableDatabase(parse(example).DATABASE_URL));
});

test("the seed reads .env and still refuses a remote or ordinary database", async () => {
  // Nothing listens on port 1: a connection error proves that the address was read and accepted.
  const unreachable = /Can't reach database server at 127\.0\.0\.1:1\b/;
  const refused = /Local disposable test\/integration DATABASE_URL required/;
  await Promise.all([
    seedRefuses("postgresql://u:p@127.0.0.1:1/festival_test", unreachable),
    seedRefuses("postgresql://u:p@db.example.test:5432/festival_test", refused),
    seedRefuses("postgresql://u:p@127.0.0.1:1/festival_radar", refused),
  ]);
});
