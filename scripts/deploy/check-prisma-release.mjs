import assert from "node:assert/strict";
import { readCatalog } from "../../lib/catalog/repository.ts";
import { closeDatabase, database } from "../../lib/database.ts";

// Run from an extracted archive after its production-only npm ci. The installer runs it on the real data before it
// stops the previous release. It only reads.
try {
  const { festivals } = await database.orm.public.Festival.aggregate((all) => ({
    festivals: all.count(),
  }));
  const catalogue = await readCatalog({ database });
  assert(catalogue.festivals.length <= festivals);
  console.log("PRISMA_RELEASE_ACCEPTANCE: client and catalogue PASS");
} finally {
  await closeDatabase();
}
