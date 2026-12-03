import { Prisma } from "@prisma/client";

/** The PostgreSQL adapter can expose a serialization abort through raw-query metadata. */
export function isPrismaSerializationConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
  if (error.code !== "P2010") return false;
  const adapter = error.meta?.driverAdapterError as
    { cause?: { originalCode?: string } } | undefined;
  return (adapter?.cause?.originalCode ?? error.meta?.code) === "40001";
}
