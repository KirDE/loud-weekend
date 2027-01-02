import type { PrismaClient } from "@prisma/client";
import { clientPools } from "../../lib/prisma-client.mjs";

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
