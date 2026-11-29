import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), "origin-import-mode-test-"));
const city = [
  "90000001",
  "Fixture City",
  "Fixture City",
  "",
  "50",
  "10",
  "P",
  "PPL",
  "ZZ",
  "",
  "",
  "",
  "",
  "",
  "123",
  "",
  "",
  "Etc/UTC",
  "2026-01-01",
].join("\t");
const postal = ["ZZ", "TEST1", "Fixture City", "", "", "", "", "", "", "50", "10", "4"].join("\t");
const places = join(dir, "places.txt");
const codes = join(dir, "postal.txt");
writeFileSync(places, city + "\n");
writeFileSync(codes, postal + "\n");
test.after(() => rmSync(dir, { recursive: true, force: true }));
function run(...args) {
  return spawnSync(
    process.execPath,
    ["scripts/import-origin-gazetteer.mjs", "--country=ZZ", "--places=" + places, ...args],
    { cwd: root, encoding: "utf8" },
  );
}
test("explicit city-only mode accepts verified places without fabricating postal data", () => {
  const result = run("--cities-only");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.city, 1);
  assert.equal(report.postal, 0);
  assert.equal(report.applied, false);
});
test("default import still requires and validates both datasets", () => {
  assert.notEqual(run().status, 0);
  const result = run("--postal=" + codes);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).postal, 1);
});
test("city-only mode rejects an ambiguous postal input rather than silently ignoring it", () => {
  assert.notEqual(run("--cities-only", "--postal=" + codes).status, 0);
});
test("city-only mode remains strict about malformed, empty and foreign-country city data", () => {
  for (const value of ["", "not a GeoNames row", city.replace("\tZZ\t", "\tZY\t")]) {
    const invalid = join(dir, "invalid.txt");
    writeFileSync(invalid, value);
    const direct = spawnSync(
      process.execPath,
      [
        "scripts/import-origin-gazetteer.mjs",
        "--country=ZZ",
        "--places=" + invalid,
        "--cities-only",
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.notEqual(direct.status, 0, direct.stdout + direct.stderr);
  }
});

test("city-only mode rejects the presence of an empty postal argument", () => {
  for (const flag of ["--postal=", "--postal"]) {
    const result = run("--cities-only", flag);
    assert.notEqual(
      result.status,
      0,
      "an unset expanded postal variable is still an ambiguous command",
    );
  }
});
