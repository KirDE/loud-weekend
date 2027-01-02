import postgres, { param, type PostgresClient } from "@prisma/orm-postgres/runtime";
import type { Scalars } from "@prisma/orm-postgres/components/runtime";
import type { ModelAccessor } from "@prisma/orm-postgres/orm-client";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract, models } from "./contract/contract.d.ts";
import contractJson from "./contract/contract.json" with { type: "json" };
import { createPool } from "./database-pool.ts";

export const contract = contractFromJson<Contract>(contractJson);

export type Database = PostgresClient<Contract>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/** The client or one of its transactions. A transaction runs its queries one after the other. */
export type DatabaseReader = Pick<Transaction, "orm" | "sql" | "raw" | "query" | "execute">;
type Enums = Database["nativeEnums"]["public"];
/** One of the values of a PostgreSQL enum. */
export type EnumValue<Name extends keyof Enums> = Enums[Name]["values"][number];
/** A stored row of a model, without its relations. */
export type Row<Model extends keyof typeof models.public> = Scalars<(typeof models.public)[Model]>;
/** The fields of a model inside a condition. */
export type Fields<Model extends keyof Database["orm"]["public"] & string> = ModelAccessor<
  Contract,
  Model,
  "public"
>;

export const openDatabase = (pool: ReturnType<typeof createPool>): Database =>
  postgres({
    contract,
    pg: pool,
    // The previous release still works while a deployment migrates, and can be restored afterwards.
    verifyContractSignature: false,
    // Without a limit, a transaction that waits for its own code would never end.
    transactionOptions: { timeout: 5000 },
  });

export const pool = createPool();

// The development server loads this module again after each change, and a test can replace the database.
const kept = globalThis as unknown as { prisma8?: Database };
export const database = kept.prisma8 ?? openDatabase(pool);
if (process.env.NODE_ENV !== "production") kept.prisma8 = database;

/** Ends the connections of `database` for good. A script that leaves them open does not exit. */
export const closeDatabase = () => pool.end();

/** Other transactions with the same key wait until this one ends. */
export async function lockInTransaction(transaction: DatabaseReader, key: string) {
  const lock = transaction.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  await transaction.execute(lock.affectedCount().build());
}

/** A time for a raw query. PostgreSQL needs its type in calculations and comparisons. */
export const timestamp = ({ raw }: DatabaseReader, time: Date | null) =>
  raw.sql`${param(time, { codecId: "pg/timestamp-date@1" })}::timestamp`.returns(
    "pg/timestamp-date@1",
  );

/** The time of the database, which decides about every lease. */
export async function databaseTime(reader: DatabaseReader) {
  const time = reader.raw.sql`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const [{ now }] = await reader.query(time.returnsRow({ now: "pg/timestamp-date@1" }).build());
  return now;
}

/** Reads that must all see the same state, in a transaction that cannot write. */
export function readSnapshot<T>(
  client: Database,
  read: (tx: DatabaseReader) => Promise<T>,
  timeout?: number,
) {
  return client.transaction(
    async (tx) => {
      await tx.execute(tx.raw.sql`SET TRANSACTION READ ONLY`.affectedCount().build());
      return read(tx);
    },
    { isolationLevel: "RepeatableRead", ...(timeout && { timeout }) },
  );
}
