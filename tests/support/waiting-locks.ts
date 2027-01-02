import type { Prisma } from "@prisma/client";

/** The locks that sessions of this database wait for. `pg_locks` alone covers the databases of other files too. */
export async function waitingLocks(db: Prisma.TransactionClient) {
  // A transaction keeps its first list of connections. Without this, it never sees a connection opened since then.
  await db.$executeRaw`SELECT pg_stat_clear_snapshot()`;
  return db.$queryRaw<{ locktype: string; relation: string | null }[]>`
    SELECT locktype, relation::regclass::text AS relation
    FROM pg_locks JOIN pg_stat_activity USING (pid)
    WHERE NOT granted AND datname = current_database()`;
}
