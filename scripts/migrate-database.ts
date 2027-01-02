import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createPostgresControlClient } from "@prisma/orm-postgres/control";
import { contractFromJson } from "@prisma/orm-postgres/static";
import emitted from "../lib/contract/contract.json" with { type: "json" };
import { closeDatabase, contract, database } from "../lib/database.ts";
import { connectionUrl } from "../lib/prisma-client.mjs";

// Brings the database to the contract, like `prisma db migrate`. The release does not contain that command, because
// its package brings more than 300 MB that the server never uses.
if (!process.env.DATABASE_URL) throw new Error("Requires DATABASE_URL");
const migrations = new URL("../migrations/", import.meta.url);
const migrationsDir = fileURLToPath(migrations);
const invocation = { cwd: process.cwd(), configPath: undefined, dbGiven: true };

/** The migrations of version 7 left their history. The first one of version 8 starts where they end. */
async function isFromVersion7() {
  const { sql } = database.raw;
  const history = sql`SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS found`;
  const [{ found }] = await database.query(history.returnsRow({ found: "pg/bool@1" }).build());
  return found;
}

async function readBaseline(): Promise<typeof contract> {
  const read = async (path: string) =>
    JSON.parse(await readFile(new URL(path, migrations), "utf8"));
  const { to } = await read("app/20270102T2200_baseline/migration.json");
  return contractFromJson(await read(`snapshots/${to}/contract.json`));
}

// A statement that waits for a lock also holds up every later query of the site.
const url = connectionUrl(process.env.DATABASE_URL);
url.searchParams.set("options", "-c lock_timeout=10s -c TimeZone=UTC");
const client = createPostgresControlClient({ connection: url.toString() });
try {
  await client.connect();
  if (!(await client.readSignature()) && (await isFromVersion7())) {
    const signed = await client.dbSign({
      contract: await readBaseline(),
      migrationsDir,
      invocation,
    });
    if (!signed.ok) throw signed.failure;
    for (const space of signed.value.spaces) {
      if (space.status !== "failed") continue;
      const places = space.schema.schema.issues.map(({ path }) => path.slice(1).join("/"));
      throw new Error(`The database differs from the contract: ${places.join(", ")}`);
    }
    console.log("Prisma 8 took over the migrations of this database");
  }
  const applied = await client.migrate({ contract: emitted, migrationsDir, invocation });
  if (!applied.ok) throw applied.failure;
  for (const { dirName } of applied.value.applied) console.log(`Applied ${dirName}`);
  console.log(applied.value.summary);
} finally {
  await client.close();
  await closeDatabase();
}
