import { Prisma } from "@prisma/client";

type DriverError = { cause?: { originalCode?: string } };
const isConflictState = (state: unknown) => state === "40001" || state === "40P01";

/**
 * PostgreSQL aborted the transaction for a serialization failure or a deadlock, so nothing was stored.
 * Prisma reports its own statements as P2034 and raw ones as P2010. An abort at commit belongs to no
 * statement, and the error of the driver adapter arrives unwrapped.
 */
export function isPrismaSerializationConflict(error: unknown): boolean {
  if (error instanceof Error && error.name === "DriverAdapterError")
    return isConflictState((error as DriverError).cause?.originalCode);
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
  if (error.code !== "P2010") return false;
  const adapter = error.meta?.driverAdapterError as DriverError | undefined;
  return isConflictState(adapter?.cause?.originalCode ?? error.meta?.code);
}
