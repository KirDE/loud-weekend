import type { Prisma } from "@prisma/client";

/** The locks that sessions of this database wait for. `pg_locks` alone covers the databases of other files too. */
export const waitingLocks = (db: Prisma.TransactionClient) =>
  db.$queryRaw<{ locktype: string; relation: string | null }[]>`
    SELECT locktype, relation::regclass::text AS relation
    FROM pg_locks JOIN pg_stat_activity USING (pid)
    WHERE NOT granted AND datname = current_database()`;
