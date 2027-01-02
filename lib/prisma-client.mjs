import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

/**
 * The pool and schema of every client, so that Prisma 8 can use the same connections (#1524). The development server
 * keeps one client but loads this module more than once, so the pools are global too.
 */
const pools = Symbol.for("loud-weekend.client-pools");
export const clientPools = (globalThis[pools] ??= new WeakMap());

/** One adapter/pool per client; Prisma $disconnect owns pool shutdown. */
export function createPrismaClient({ url = process.env.DATABASE_URL, ...options } = {}) {
  // Keep imports/builds and invalid-argument CLI paths lazy, without allowing pg
  // to fall back to a local/default database when configuration is missing.
  const parsed = new URL(url || "postgresql://missing.invalid/unconfigured");
  const schema = parsed.searchParams.get("schema") ?? "public";
  // pg does not understand Prisma's pool/namespace URL parameters.
  const integerParameter = (name, fallback) => {
    const value = parsed.searchParams.get(name);
    if (value === null) return fallback;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new Error(`Invalid database parameter: ${name}`);
    return Number(value);
  };
  const max = integerParameter("connection_limit", 10);
  // pg uses a single timeout for pool acquisition and new connections.
  const connectionTimeoutMillis =
    integerParameter("pool_timeout", integerParameter("connect_timeout", 10)) * 1000;
  if (max < 1) throw new Error("connection_limit must be positive");
  for (const name of ["schema", "connection_limit", "connect_timeout", "pool_timeout"])
    parsed.searchParams.delete(name);
  const pool = new pg.Pool({ connectionString: parsed.toString(), max, connectionTimeoutMillis });
  const adapter = new PrismaPg(pool, { schema, disposeExternalPool: true });
  if (!url)
    adapter.connect = async () => {
      throw new Error("DATABASE_URL is required to connect");
    };
  const client = new PrismaClient({ ...options, adapter });
  // Version 7 ends the pool only if it has used it. The idle connections of version 8 would keep a script running.
  const disconnect = client.$disconnect;
  client.$disconnect = async () => {
    await disconnect.call(client);
    if (!pool.ending) await pool.end();
  };
  clientPools.set(client, { pool, schema });
  return client;
}
