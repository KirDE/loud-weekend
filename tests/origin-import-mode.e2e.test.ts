// test-suite: catalog-db
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { db } from "../lib/db.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
requireLocalDisposableDatabase(process.env.DATABASE_URL);
test("city-only application preserves postal/other-country data and rolls back malformed refreshes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "city-only-database-test-"));
  const path = join(dir, "places.txt");
  const rows = [
    {
      id: "city-mode-old",
      countryCode: "ZZ",
      name: "Old City",
      searchName: "old city",
      latitude: 50,
      longitude: 10,
    },
    {
      id: "city-mode-postal",
      countryCode: "ZZ",
      name: "Postal",
      searchName: "postal",
      latitude: 50,
      longitude: 10,
      postalCode: "TEST1",
      postalKey: "test1",
    },
    {
      id: "city-mode-other",
      countryCode: "ZY",
      name: "Other",
      searchName: "other",
      latitude: 51,
      longitude: 11,
    },
  ];
  try {
    await db.geographicOrigin.createMany({ data: rows });
    const before = await db.geographicOrigin.findMany({ orderBy: { id: "asc" } });
    writeFileSync(
      path,
      [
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
      ].join("\t") + "\n",
    );
    const run = () =>
      spawnSync(
        process.execPath,
        [
          "scripts/import-origin-gazetteer.mjs",
          "--country=ZZ",
          "--places=" + path,
          "--cities-only",
          "--apply",
        ],
        { cwd: root, encoding: "utf8" },
      );
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), {
      countryCode: "ZZ",
      applied: true,
      citiesOnly: true,
      city: 1,
      postal: 0,
    });
    const after = await db.geographicOrigin.findMany({ orderBy: { id: "asc" } });
    for (const id of ["city-mode-postal", "city-mode-other"]) {
      assert.deepEqual(
        after.find((row) => row.id === id),
        before.find((row) => row.id === id),
      );
    }
    assert.equal(
      after.some((row) => row.id === "city-mode-old"),
      false,
    );
    assert.equal(
      after.some((row) => row.id === "gn:90000001" && row.countryCode === "ZZ"),
      true,
    );
    assert.equal(run().status, 0, "replaying identical city data remains safe");
    writeFileSync(path, "malformed\n");
    assert.notEqual(run().status, 0);
    assert.deepEqual(
      await db.geographicOrigin.findMany({ orderBy: { id: "asc" } }),
      after,
      "failed refresh must restore the entire prior generation",
    );
  } finally {
    await db.geographicOrigin.deleteMany({ where: { countryCode: { in: ["ZZ", "ZY"] } } });
    await db.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  }
});
