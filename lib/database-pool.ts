import { Pool } from "pg";

/** The address for pg, which does not understand the pool and schema parameters of Prisma. */
export function connectionUrl(address: string) {
  const url = new URL(address);
  // The contract names the schema of every table.
  if ((url.searchParams.get("schema") ?? "public") !== "public")
    throw new Error("The application reads only the schema public");
  for (const name of ["schema", "connection_limit", "connect_timeout", "pool_timeout"])
    url.searchParams.delete(name);
  return url;
}

/** `connection_limit` and `pool_timeout` in the address set the limits of the pool. */
export function createPool(address = process.env.DATABASE_URL) {
  // A build and the help of a script need no database. Without an address, pg would try a local one.
  if (!address) {
    const pool = new Pool();
    pool.connect = async () => {
      throw new Error("DATABASE_URL is required to connect");
    };
    return pool;
  }
  const parameters = new URL(address).searchParams;
  const limit = (name: string, fallback: number) => {
    const value = parameters.get(name);
    if (value === null) return fallback;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new Error(`Invalid database parameter: ${name}`);
    return Number(value);
  };
  const max = limit("connection_limit", 10);
  if (max < 1) throw new Error("connection_limit must be positive");
  return new Pool({
    connectionString: connectionUrl(address).href,
    max,
    // pg has one limit for a new connection and for a free one.
    connectionTimeoutMillis: limit("pool_timeout", limit("connect_timeout", 10)) * 1000,
    // The columns have no zone. PostgreSQL fills them with the time in the zone of the session.
    options: "-c TimeZone=UTC",
  });
}
