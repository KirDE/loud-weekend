import type { Prisma, PrismaClient } from "@prisma/client";
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { PoolClient } from "pg";
import type { Contract } from "../../lib/contract/contract.d.ts";
import contractJson from "../../lib/contract/contract.json" with { type: "json" };
import type { Database } from "../../lib/database.ts";
import { clientPools } from "../../lib/prisma-client.mjs";

const contract = contractFromJson<Contract>(contractJson);

/**
 * Prisma 8 inside a transaction of version 7, for a test that changes rows, reads them and rolls back. Its own
 * transactions become savepoints, because a COMMIT would end the outer transaction.
 */
export async function databaseWithin(
  db: PrismaClient,
  tx: Prisma.TransactionClient,
): Promise<Database> {
  const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const { pool } = clientPools.get(db)!;
  const { _clients } = pool as unknown as { _clients: (PoolClient & { processID: number })[] };
  const client = _clients.find(({ processID }) => processID === pid)!;
  const savepoint = (text: string) =>
    text.startsWith("BEGIN")
      ? "SAVEPOINT inner_transaction"
      : text === "COMMIT"
        ? "RELEASE SAVEPOINT inner_transaction"
        : text === "ROLLBACK"
          ? "ROLLBACK TO SAVEPOINT inner_transaction"
          : text;
  const pg = new Proxy(client, {
    get(target, name) {
      if (name === "release") return () => {};
      if (name === "query")
        return (query: unknown, ...rest: unknown[]) =>
          Reflect.apply(target.query, target, [
            typeof query === "string" ? savepoint(query) : query,
            ...rest,
          ]);
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return postgres({ contract, pg, verifyContractSignature: false });
}

/** Call `start` with the text of every statement and the function it returns when the statement has ended. */
export function watchStatements(db: PrismaClient, start: (text: string) => () => void) {
  const { pool } = clientPools.get(db)!;
  pool.on("connect", (client) => {
    const run = client.query.bind(client) as (...args: unknown[]) => unknown;
    Object.assign(client, {
      query(...args: unknown[]) {
        const [query] = args;
        const end = start(typeof query === "string" ? query : (query as { text: string }).text);
        const result = run(...args);
        if (result instanceof Promise) result.then(end, end);
        else end();
        return result;
      },
    });
  });
}
