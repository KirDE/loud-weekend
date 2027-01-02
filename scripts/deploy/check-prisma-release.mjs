import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { readCatalog } from "../../lib/catalog/repository.ts";
import { databaseOf } from "../../lib/database.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";

// Run from an extracted archive AFTER its production-only npm ci and generation.
// No catalogue or provider changes: the intentional failure rolls back all SQL.
const require = createRequire(import.meta.url);
// adapter-pg intentionally does not export its package.json subpath.
const adapterPackage = JSON.parse(
  readFileSync(resolve(dirname(require.resolve("@prisma/adapter-pg")), "../package.json"), "utf8"),
);
const versions = ["@prisma/prisma7", "@prisma/client"]
  .map((name) => require(`${name}/package.json`).version)
  .concat(adapterPackage.version);
assert.equal(new Set(versions).size, 1, "CLI, client and adapter must match");
assert.match(versions[0], /^7\./);
const db = createPrismaClient();
const rollback = new Error("expected release acceptance rollback");
try {
  const instant = new Date("2027-07-01T01:23:45.678Z");
  await assert.rejects(
    db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        "CREATE TEMP TABLE prisma_release_probe (at timestamp(3) NOT NULL) ON COMMIT DROP",
      );
      await tx.$executeRaw`INSERT INTO prisma_release_probe VALUES (${instant})`;
      const [row] = await tx.$queryRaw`SELECT at FROM prisma_release_probe`;
      assert.equal(row.at.toISOString(), instant.toISOString());
      throw rollback;
    }),
    (error) => error === rollback,
  );
  const [state] =
    await db.$queryRaw`SELECT to_regclass('pg_temp.prisma_release_probe')::text AS name`;
  assert.equal(state.name, null);
  // Both versions answer from the same connections while the queries move to version 8 (#1524).
  const database = databaseOf(db);
  const { festivals } = await database.orm.public.Festival.aggregate((all) => ({
    festivals: all.count(),
  }));
  assert.equal(festivals, await db.festival.count());
  // The installer runs this on the real data before it stops the previous release.
  const catalogue = await readCatalog({ database });
  assert(catalogue.festivals.length <= festivals);
  console.log("PRISMA_RELEASE_ACCEPTANCE: versions, both clients, rollback and catalogue PASS");
} finally {
  await db.$disconnect();
}
