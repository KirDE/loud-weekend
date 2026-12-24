import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
const seed = fileURLToPath(new URL("./support/seed-database.ts", import.meta.url));

/** Run the seed in a directory whose .env holds only the given database address. */
function seedWithEnvFile(databaseUrl) {
  const directory = mkdtempSync(join(tmpdir(), "local-setup-"));
  try {
    writeFileSync(join(directory, ".env"), `DATABASE_URL=${databaseUrl}\n`);
    const env = { ...process.env };
    delete env.DATABASE_URL;
    const args = ["--import", import.meta.resolve("tsx"), seed];
    const run = spawnSync(process.execPath, args, { cwd: directory, env, encoding: "utf8" });
    assert.notEqual(run.status, 0);
    return run.stderr;
  } finally {
    rmSync(directory, { recursive: true, force: true });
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

test("the seed reads .env and still refuses a remote or ordinary database", () => {
  // Nothing listens on port 1: a connection error proves that the address was read and accepted.
  const unreachable = /Can't reach database server at 127\.0\.0\.1:1\b/;
  assert.match(seedWithEnvFile("postgresql://u:p@127.0.0.1:1/festival_test"), unreachable);
  const refused = /Local disposable test\/integration DATABASE_URL required/;
  assert.match(seedWithEnvFile("postgresql://u:p@db.example.test:5432/festival_test"), refused);
  assert.match(seedWithEnvFile("postgresql://u:p@127.0.0.1:1/festival_radar"), refused);
});
