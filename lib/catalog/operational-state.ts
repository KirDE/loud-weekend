import { randomUUID } from "node:crypto";
import type { Database, DatabaseReader } from "../database.ts";

export type Lease = { key: string; owner: string };
const leaseLost = () => new Error("Operational state lease lost");

/** The stored states with these keys. A missing key has no row. */
export const readStates = ({ orm }: Pick<DatabaseReader, "orm">, keys: string[]) =>
  orm.public.OperationalState.where((state) => state.key.in(keys)).all();

export async function claimOperationalState(database: Database, key: string) {
  if (!/^[a-z][a-z0-9-]{1,80}$/.test(key)) throw new Error("Invalid operational key");
  const { sql } = database.raw;
  const owner = randomUUID();
  await database.execute(
    sql`INSERT INTO "OperationalState" (key, payload) VALUES (${key}, '{}'::jsonb)
      ON CONFLICT (key) DO NOTHING`
      .affectedCount()
      .build(),
  );
  const rows = await database.query(
    sql`UPDATE "OperationalState" SET "leaseOwner" = ${owner},
        "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + interval '2 hours'
      WHERE key = ${key}
        AND ("leaseOwner" IS NULL OR "leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
      RETURNING payload`
      .returnsRow({ payload: "pg/jsonb@1" })
      .build(),
  );
  if (rows.length !== 1) throw new Error("Operational task already running");
  const release = async () => {
    await database.execute(
      sql`UPDATE "OperationalState" SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL
        WHERE key = ${key} AND "leaseOwner" = ${owner}`
        .affectedCount()
        .build(),
    );
    process.off("SIGTERM", stop);
  };
  // A deployment stops a running job with SIGTERM, which systemd can repeat during the release.
  const stop = () => void release().finally(() => process.exit(143));
  process.on("SIGTERM", stop);
  return {
    key,
    owner,
    payload: rows[0].payload as unknown,
    save: (value: unknown) => saveLeasedState(database, { key, owner }, value),
    release,
  };
}

/** Keeps the lease for the rest of the transaction, so that no other run can take it over before the commit. */
export async function requireLease(tx: DatabaseReader, { key, owner }: Lease) {
  const held = await tx.query(
    tx.raw.sql`SELECT key FROM "OperationalState" WHERE key = ${key} AND "leaseOwner" = ${owner}
      AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`
      .returnsRow({ key: "pg/text@1" })
      .build(),
  );
  if (held.length !== 1) throw leaseLost();
}

export async function saveLeasedState(
  reader: DatabaseReader,
  { key, owner }: Lease,
  payload: unknown,
) {
  const { affectedRows } = await reader.execute(
    reader.raw.sql`UPDATE "OperationalState" SET payload = ${JSON.stringify(payload)}::jsonb,
        "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE key = ${key} AND "leaseOwner" = ${owner}
        AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')`
      .affectedCount()
      .build(),
  );
  if (affectedRows !== 1) throw leaseLost();
}
